
// ==UserScript==
// @name         The Flock's Price Tracker
// @namespace    stature-price-tracker
// @version      1.2.0
// @description  Automatically collect and share STATURE abroad prices
// @match        https://playstature.com/travel.php*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      stature-price-tracker.onrender.com
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const API = 'https://stature-price-tracker.onrender.com';

    const SCAN_INTERVAL = 5 * 1000;
    const REFRESH_INTERVAL = 30 * 1000;

    let scanInProgress = false;
    let sharedPrices = [];
    let selectedDestination = 'all';

    // --------------------------------------------------
    // HELPERS
    // --------------------------------------------------

    function clean(value) {
        return String(value || '').trim().replace(/\s+/g, ' ');
    }

    function slug(value) {
        return clean(value)
            .toLowerCase()
            .replace(/ market$/i, '')
            .replace(/ harbour$/i, '')
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '');
    }

    function money(value) {
        if (!value) return null;

        const text = String(value).trim();

        if (!text || text.includes('—') || text.includes('-')) {
            return null;
        }

        const number = text.replace(/[^0-9.]/g, '');

        if (!number) return null;

        const parsed = Number(number);

        return Number.isFinite(parsed) ? parsed : null;
    }

    function getDestination() {
        const heading = document.querySelector(
            '#market .ct-panel-head h2'
        );

        if (!heading) return null;

        const name = clean(heading.textContent)
            .replace(/ market$/i, '')
            .replace(/ harbour$/i, '');

        return {
            name,
            id: slug(name)
        };
    }

    // --------------------------------------------------
    // COLLECT PRICES FROM THE TRAVEL PAGE
    // --------------------------------------------------

    function collectPrices() {
        const destination = getDestination();

        if (!destination) return [];

        const observations = [];

        // Market prices
        document.querySelectorAll('#market .tr-mrow').forEach(row => {
            const nameElement = row.querySelector('.tr-good b');
            const idElement = row.querySelector(
                'input[name="good"]'
            );

            if (!nameElement || !idElement) return;

            const buyElement = row.querySelector('[data-l="Buy"]');
            const sellElement = row.querySelector('[data-l="Sell"]');

            const buyUnavailable = buyElement?.querySelector(
                '[title="Not sold here"]'
            );

            const buyPrice = buyUnavailable
                ? null
                : money(buyElement?.textContent);

            const sellPrice = money(sellElement?.textContent);

            observations.push({
                destination: destination.id,
                destinationName: destination.name,
                item: clean(idElement.value),
                itemName: clean(nameElement.textContent),
                category: 'market',
                buyPrice,
                sellPrice
            });
        });

        // Speciality shop prices
        document.querySelectorAll('.tr-shop li').forEach(row => {
            const nameElement = row.querySelector('b');
            const idElement = row.querySelector(
                'input[name="item"]'
            );
            const button = row.querySelector('button');

            if (!nameElement || !idElement || !button) return;

            const buttonText = clean(button.textContent);
            const price = money(buttonText);

            observations.push({
                destination: destination.id,
                destinationName: destination.name,
                item: clean(idElement.value),
                itemName: clean(nameElement.textContent),
                category: 'speciality_shop',
                buyPrice: price,
                sellPrice: null
            });
        });

        return observations;
    }

    // --------------------------------------------------
    // API REQUEST
    // --------------------------------------------------

    function request(method, endpoint, data = null) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method,
                url: API + endpoint,
                headers: {
                    'Content-Type': 'application/json'
                },
                data: data ? JSON.stringify(data) : null,

                onload(response) {
                    try {
                        const result = JSON.parse(response.responseText);

                        if (
                            response.status < 200 ||
                            response.status >= 300
                        ) {
                            reject(
                                new Error(
                                    result.error ||
                                    `HTTP ${response.status}`
                                )
                            );
                            return;
                        }

                        resolve(result);
                    } catch (error) {
                        reject(error);
                    }
                },

                onerror() {
                    reject(new Error('Could not connect to the tracker API.'));
                },

                ontimeout() {
                    reject(new Error('API request timed out.'));
                },

                timeout: 15000
            });
        });
    }

    // --------------------------------------------------
    // STATUS DISPLAY
    // --------------------------------------------------

    function setStatus(message, type = 'normal') {
        const element = document.getElementById(
            'stature-tracker-status'
        );

        if (!element) return;

        element.textContent = message;

        element.style.color =
            type === 'error' ? '#ff7777' :
            type === 'success' ? '#7ee787' :
            '#cccccc';
    }

    // --------------------------------------------------
    // AUTOMATIC SCAN AND UPLOAD
    // --------------------------------------------------

    async function scanAndUpload() {
        if (scanInProgress) return;

        scanInProgress = true;

        try {
            const observations = collectPrices();

            if (!observations.length) {
                setStatus('Waiting for travel prices...');
                return;
            }

            const changed = [];

            observations.forEach(observation => {
                const key = [
                    'stature_price_item',
                    observation.destination,
                    observation.item,
                    observation.category
                ].join('_');

                const signature = JSON.stringify([
                    observation.buyPrice,
                    observation.sellPrice
                ]);

                const previous = GM_getValue(key, null);

                if (previous !== signature) {
                    changed.push({
                        ...observation,
                        _signature: signature,
                        _storageKey: key
                    });
                }
            });

            if (!changed.length) {
                setStatus(
                    `Automatic scanning active · ${observations.length} prices checked`
                );
                return;
            }

            const payload = changed.map(observation => ({
                destination: observation.destination,
                destinationName: observation.destinationName,
                item: observation.item,
                itemName: observation.itemName,
                category: observation.category,
                buyPrice: observation.buyPrice,
                sellPrice: observation.sellPrice
            }));

            const response = await request(
                'POST',
                '/api/observations',
                { observations: payload }
            );

            if (
                response.saved !== undefined &&
                response.saved !== changed.length
            ) {
                throw new Error('Not all prices were saved.');
            }

            // Save local signatures only after successful upload.
            changed.forEach(observation => {
                GM_setValue(
                    observation._storageKey,
                    observation._signature
                );
            });

            setStatus(
                `Uploaded ${changed.length} changed price(s)`,
                'success'
            );

            await refreshPrices(false);

        } catch (error) {
            console.error('[STATURE Tracker] Scan error:', error);
            setStatus('Upload error: ' + error.message, 'error');
        } finally {
            scanInProgress = false;
        }
    }

    // --------------------------------------------------
    // REFRESH SHARED PRICES
    // --------------------------------------------------

    async function refreshPrices(showStatus = true) {
        try {
            const response = await request(
                'GET',
                '/api/prices'
            );

            sharedPrices =
                response.prices ||
                response.data?.prices ||
                response.data ||
                [];

            if (!Array.isArray(sharedPrices)) {
                sharedPrices = [];
            }

            renderPrices();

            if (showStatus) {
                setStatus(
                    `Shared prices refreshed · ${sharedPrices.length} entries`,
                    'success'
                );
            }

        } catch (error) {
            console.error('[STATURE Tracker] Refresh error:', error);

            if (showStatus) {
                setStatus('Refresh error: ' + error.message, 'error');
            }
        }
    }

    // --------------------------------------------------
    // USER INTERFACE
    // --------------------------------------------------

    function createPanel() {
        if (document.getElementById('stature-tracker-panel')) {
            return;
        }

        const panel = document.createElement('div');

        panel.id = 'stature-tracker-panel';

        panel.innerHTML = `
            <div class="st-header">
                <strong>The Flock's Price Tracker</strong>
                <span class="st-version">v1.2</span>
            </div>

            <div class="st-status" id="stature-tracker-status">
                Starting automatic tracker...
            </div>

            <div class="st-controls">
                <select id="stature-destination-filter">
                    <option value="all">All destinations</option>
                </select>

                <button id="stature-refresh-button">
                    Refresh Prices
                </button>
            </div>

            <div class="st-price-count" id="stature-price-count">
                Loading shared prices...
            </div>

            <div class="st-prices" id="stature-shared-prices">
                Loading...
            </div>

            <div class="st-footer">
                Automatic scan every 5 seconds
            </div>
        `;

        const style = document.createElement('style');

        style.textContent = `
            #stature-tracker-panel {
                position: fixed;
                right: 15px;
                bottom: 15px;
                width: 360px;
                max-height: 65vh;
                z-index: 999999;
                background: #20242b;
                color: #eeeeee;
                border: 1px solid #454b55;
                border-radius: 9px;
                box-shadow: 0 4px 18px rgba(0,0,0,.45);
                font-family: Arial, sans-serif;
                font-size: 13px;
                overflow: hidden;
            }

            #stature-tracker-panel .st-header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 11px 13px;
                background: #303741;
                border-bottom: 1px solid #454b55;
            }

            #stature-tracker-panel .st-header strong {
                font-size: 14px;
            }

            #stature-tracker-panel .st-version {
                color: #aab3bf;
                font-size: 11px;
            }

            #stature-tracker-panel .st-status {
                padding: 9px 13px;
                color: #cccccc;
                font-size: 11px;
                border-bottom: 1px solid #383e47;
            }

            #stature-tracker-panel .st-controls {
                display: flex;
                gap: 7px;
                padding: 9px;
            }

            #stature-tracker-panel select,
            #stature-tracker-panel button {
                background: #343b46;
                color: white;
                border: 1px solid #59616e;
                border-radius: 5px;
                padding: 7px;
                font-size: 11px;
            }

            #stature-tracker-panel select {
                flex: 1;
                min-width: 0;
            }

            #stature-tracker-panel button {
                cursor: pointer;
            }

            #stature-tracker-panel button:hover {
                background: #46515f;
            }

            #stature-tracker-panel .st-price-count {
                padding: 4px 12px 8px;
                color: #aab3bf;
                font-size: 11px;
            }

            #stature-tracker-panel .st-prices {
                overflow-y: auto;
                max-height: 38vh;
                padding: 0 10px 10px;
            }

            #stature-tracker-panel .st-destination {
                padding: 8px 3px 5px;
                color: #8fc7ff;
                font-weight: bold;
                border-bottom: 1px solid #454b55;
            }

            #stature-tracker-panel .st-item {
                padding: 7px 3px;
                border-bottom: 1px solid #353b44;
            }

            #stature-tracker-panel .st-item-name {
                font-weight: bold;
                margin-bottom: 3px;
            }

            #stature-tracker-panel .st-item-prices {
                color: #c4cbd4;
                font-size: 11px;
            }

            #stature-tracker-panel .st-footer {
                padding: 8px 12px;
                background: #292f38;
                color: #9da8b5;
                font-size: 10px;
                text-align: center;
                border-top: 1px solid #454b55;
            }
        `;

        document.head.appendChild(style);
        document.body.appendChild(panel);

        document.getElementById(
            'stature-refresh-button'
        ).addEventListener('click', () => refreshPrices(true));

        document.getElementById(
            'stature-destination-filter'
        ).addEventListener('change', event => {
            selectedDestination = event.target.value;
            renderPrices();
        });
    }

    // --------------------------------------------------
    // DISPLAY SHARED PRICES
    // --------------------------------------------------

    function renderPrices() {
        const container = document.getElementById(
            'stature-shared-prices'
        );

        const count = document.getElementById(
            'stature-price-count'
        );

        const filter = document.getElementById(
            'stature-destination-filter'
        );

        if (!container || !count || !filter) return;

        // Update destination dropdown.
        const destinations = [
            ...new Map(
                sharedPrices.map(price => [
                    price.destination,
                    price.destinationName || price.destination
                ])
            )
        ].sort((a, b) => String(a[1]).localeCompare(String(b[1])));

        const currentSelection = selectedDestination;

        filter.innerHTML =
            '<option value="all">All destinations</option>';

        destinations.forEach(([id, name]) => {
            const option = document.createElement('option');
            option.value = id;
            option.textContent = name;
            filter.appendChild(option);
        });

        filter.value = currentSelection;

        if (filter.value !== currentSelection) {
            selectedDestination = 'all';
            filter.value = 'all';
        }

        const filtered = sharedPrices.filter(price => {
            return selectedDestination === 'all' ||
                price.destination === selectedDestination;
        });

        count.textContent =
            `${filtered.length} shared price entries`;

        if (!filtered.length) {
            container.textContent = 'No shared prices available yet.';
            return;
        }

        const grouped = {};

        filtered.forEach(price => {
            const destination =
                price.destinationName || price.destination || 'Unknown';

            if (!grouped[destination]) {
                grouped[destination] = [];
            }

            grouped[destination].push(price);
        });

        container.innerHTML = '';

        Object.keys(grouped)
            .sort()
            .forEach(destination => {
                const heading = document.createElement('div');
                heading.className = 'st-destination';
                heading.textContent = destination;
                container.appendChild(heading);

                grouped[destination].forEach(price => {
                    const item = document.createElement('div');
                    item.className = 'st-item';

                    const name = document.createElement('div');
                    name.className = 'st-item-name';
                    name.textContent = price.itemName || price.item;

                    const prices = document.createElement('div');
                    prices.className = 'st-item-prices';

                    const buy = price.buyPrice == null
                        ? '—'
                        : '£' + Number(price.buyPrice).toLocaleString();

                    const sell = price.sellPrice == null
                        ? '—'
                        : '£' + Number(price.sellPrice).toLocaleString();

                    prices.textContent =
                        price.category === 'speciality_shop'
                            ? `Shop price: ${buy}`
                            : `Buy: ${buy}  |  Sell: ${sell}`;

                    item.appendChild(name);
                    item.appendChild(prices);
                    container.appendChild(item);
                });
            });
    }

    // --------------------------------------------------
    // START TRACKER
    // --------------------------------------------------

    function start() {
        createPanel();

        // Initial scan and shared price refresh.
        scanAndUpload();
        refreshPrices();

        // Automatic scanning every 5 seconds.
        setInterval(scanAndUpload, SCAN_INTERVAL);

        // Refresh shared prices every 30 seconds.
        setInterval(() => refreshPrices(false), REFRESH_INTERVAL);

        console.log('[STATURE Tracker] Version 1.2 started.');
    }

    start();

})();
