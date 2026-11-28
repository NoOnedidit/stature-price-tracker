
// ==UserScript==
// @name         The Flock's Price Tracker
// @namespace    stature-price-tracker
// @version      1.5.0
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

    const CONTRABAND_ITEMS = [
        'counterfeit watches',
        'unlicensed pharmaceuticals',
        'unregistered gun parts'
    ];

    const GREYHAVEN_UPGRADES = [
        'bolted lockbox',
        'hidden compartment',
        'steamer trunk'
    ];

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

    function normaliseItemName(value) {
        return clean(value)
            .toLowerCase()
            .replace(/\s+contraband$/i, '')
            .replace(/[^a-z0-9]+/g, ' ')
            .trim();
    }

    // Greyhaven Smoked Fish must always use smoked_fish.
    function canonicalItemId(destination, item, itemName) {
        const destinationId = slug(destination);
        const name = normaliseItemName(itemName);

        if (
            destinationId === 'greyhaven' &&
            name === 'smoked fish'
        ) {
            return 'smoked_fish';
        }

        return clean(item);
    }

    // Remove the old incorrectly identified seafood record.
    function isOldGreyhavenSmokedFishAlias(price) {
        const destination = slug(
            price.destinationName || price.destination
        );

        const item = normaliseItemName(price.item);
        const name = normaliseItemName(price.itemName);

        return destination === 'greyhaven' &&
            item === 'seafood' &&
            name === 'smoked fish';
    }

    function isContraband(price) {
        const name = normaliseItemName(
            price.itemName || price.item
        );

        return CONTRABAND_ITEMS.includes(name);
    }

    function isGreyhavenTravelGear(price) {
        const destination = slug(
            price.destinationName || price.destination
        );

        const name = normaliseItemName(
            price.itemName || price.item
        );

        const itemId = normaliseItemName(price.item);

        return destination === 'greyhaven' &&
            (name === 'travel gear' || itemId === 'travel gear');
    }

    function isGreyhavenUpgrade(price) {
        const destination = slug(
            price.destinationName || price.destination
        );

        const name = normaliseItemName(
            price.itemName || price.item
        );

        const itemId = normaliseItemName(price.item);

        return destination === 'greyhaven' &&
            (
                GREYHAVEN_UPGRADES.includes(name) ||
                GREYHAVEN_UPGRADES.includes(itemId)
            );
    }

    function isExcludedGreyhavenItem(price) {
        return isGreyhavenTravelGear(price) ||
            isGreyhavenUpgrade(price);
    }

    function displayItemName(price) {
        return clean(price.itemName || price.item)
            .replace(/\s+contraband$/i, '');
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
    // COLLECT PRICES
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

            const itemName = clean(nameElement.textContent);

            const observation = {
                destination: destination.id,
                destinationName: destination.name,
                item: canonicalItemId(
                    destination.id,
                    idElement.value,
                    itemName
                ),
                itemName,
                category: 'market',
                buyPrice: null,
                sellPrice: null
            };

            if (isExcludedGreyhavenItem(observation)) return;

            const buyElement = row.querySelector('[data-l="Buy"]');
            const sellElement = row.querySelector('[data-l="Sell"]');

            const buyUnavailable = buyElement?.querySelector(
                '[title="Not sold here"]'
            );

            observation.buyPrice = buyUnavailable
                ? null
                : money(buyElement?.textContent);

            observation.sellPrice = money(sellElement?.textContent);

            observations.push(observation);
        });

        // Speciality shop prices
        document.querySelectorAll('.tr-shop li').forEach(row => {
            const nameElement = row.querySelector('b');
            const idElement = row.querySelector(
                'input[name="item"]'
            );
            const button = row.querySelector('button');

            if (!nameElement || !idElement || !button) return;

            const itemName = clean(nameElement.textContent);

            const observation = {
                destination: destination.id,
                destinationName: destination.name,
                item: canonicalItemId(
                    destination.id,
                    idElement.value,
                    itemName
                ),
                itemName,
                category: 'speciality_shop',
                buyPrice: money(button.textContent),
                sellPrice: null
            };

            if (isExcludedGreyhavenItem(observation)) return;

            observations.push(observation);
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
                            reject(new Error(
                                result.error || `HTTP ${response.status}`
                            ));
                            return;
                        }

                        resolve(result);
                    } catch (error) {
                        reject(error);
                    }
                },

                onerror() {
                    reject(new Error(
                        'Could not connect to the tracker API.'
                    ));
                },

                ontimeout() {
                    reject(new Error('API request timed out.'));
                },

                timeout: 15000
            });
        });
    }

    // --------------------------------------------------
    // STATUS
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

            if (!observations.length) {
                setStatus('Waiting for travel prices...');
                return;
            }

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
            console.error('[Flock Tracker] Scan error:', error);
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
            const response = await request('GET', '/api/prices');

            let prices =
                response.prices ||
                response.data?.prices ||
                response.data ||
                [];

            if (!Array.isArray(prices)) {
                prices = [];
            }

            // Hide old Greyhaven Travel Gear and upgrade entries.
            prices = prices.filter(price =>
                !isExcludedGreyhavenItem(price)
            );

            // Hide the old incorrect seafood alias.
            prices = prices.filter(price =>
                !isOldGreyhavenSmokedFishAlias(price)
            );

            // Prevent duplicate entries with the same destination,
            // item name and category. Keep the newest observation.
            const unique = new Map();

            prices.forEach(price => {
                const key = [
                    slug(price.destination),
                    normaliseItemName(price.itemName || price.item),
                    price.category || 'market'
                ].join('_');

                const existing = unique.get(key);

                if (!existing) {
                    unique.set(key, price);
                    return;
                }

                const oldTime = Date.parse(
                    existing.observedAt || 0
                );

                const newTime = Date.parse(
                    price.observedAt || 0
                );

                if (newTime > oldTime) {
                    unique.set(key, price);
                }
            });

            sharedPrices = [...unique.values()];

            renderPrices();

            if (showStatus) {
                setStatus(
                    `Shared prices refreshed · ${sharedPrices.length} entries`,
                    'success'
                );
            }

        } catch (error) {
            console.error('[Flock Tracker] Refresh error:', error);

            if (showStatus) {
                setStatus('Refresh error: ' + error.message, 'error');
            }
        }
    }

    // --------------------------------------------------
    // WINDOW POSITION AND SIZE
    // --------------------------------------------------

    function saveWindowSize() {
        const panel = document.getElementById(
            'stature-tracker-panel'
        );

        if (!panel || panel.classList.contains('st-minimized')) {
            return;
        }

        const rect = panel.getBoundingClientRect();

        GM_setValue('flock_window_width', Math.round(rect.width));
        GM_setValue('flock_window_height', Math.round(rect.height));
    }

    function saveWindowPosition() {
        const panel = document.getElementById(
            'stature-tracker-panel'
        );

        if (!panel) return;

        const rect = panel.getBoundingClientRect();

        GM_setValue('flock_window_left', Math.round(rect.left));
        GM_setValue('flock_window_top', Math.round(rect.top));
    }

    // --------------------------------------------------
    // CREATE WINDOW
    // --------------------------------------------------

    function createPanel() {
        if (document.getElementById('stature-tracker-panel')) {
            return;
        }

        const panel = document.createElement('div');
        panel.id = 'stature-tracker-panel';

        const savedWidth = Number(
            GM_getValue('flock_window_width', 380)
        );

        const savedHeight = Number(
            GM_getValue('flock_window_height', 500)
        );

        panel.style.width =
            `${Math.min(900, Math.max(300, savedWidth))}px`;

        panel.style.height =
            `${Math.min(window.innerHeight * 0.85, Math.max(200, savedHeight))}px`;

        const savedLeft = GM_getValue('flock_window_left', null);
        const savedTop = GM_getValue('flock_window_top', null);

        if (
            savedLeft !== null &&
            savedTop !== null &&
            Number.isFinite(Number(savedLeft)) &&
            Number.isFinite(Number(savedTop))
        ) {
            panel.style.left = Math.max(
                0,
                Math.min(
                    window.innerWidth - 100,
                    Number(savedLeft)
                )
            ) + 'px';

            panel.style.top = Math.max(
                0,
                Math.min(
                    window.innerHeight - 60,
                    Number(savedTop)
                )
            ) + 'px';

            panel.style.right = 'auto';
            panel.style.bottom = 'auto';
        }

        panel.innerHTML = `
            <div class="st-header">
                <strong>The Flock's Price Tracker</strong>
                <button id="stature-minimize-button"
                    title="Minimise or restore tracker">−</button>
            </div>

            <div class="st-body">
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
                    Automatic scanning every 5 seconds
                </div>
            </div>
        `;

        const style = document.createElement('style');

        style.textContent = `
            #stature-tracker-panel {
                position: fixed;
                right: 15px;
                bottom: 15px;
                z-index: 999999;
                display: flex;
                flex-direction: column;
                min-width: 300px;
                min-height: 200px;
                max-width: 85vw;
                max-height: 85vh;
                resize: both;
                overflow: auto;
                box-sizing: border-box;
                background: #20242b;
                color: #eeeeee;
                border: 1px solid #59616e;
                border-radius: 9px;
                box-shadow: 0 4px 18px rgba(0,0,0,.45);
                font-family: Arial, sans-serif;
                font-size: 13px;
            }

            #stature-tracker-panel .st-header {
                display: flex;
                flex: 0 0 auto;
                justify-content: space-between;
                align-items: center;
                gap: 10px;
                padding: 11px 13px;
                background: #303741;
                border-bottom: 1px solid #454b55;
                cursor: move;
                user-select: none;
                touch-action: none;
            }

            #stature-tracker-panel .st-header strong {
                font-size: 14px;
                pointer-events: none;
            }

            #stature-tracker-panel button {
                background: #343b46;
                color: white;
                border: 1px solid #59616e;
                border-radius: 5px;
                padding: 7px;
                font-size: 11px;
                cursor: pointer;
            }

            #stature-tracker-panel button:hover {
                background: #46515f;
            }

            #stature-tracker-panel #stature-minimize-button {
                min-width: 28px;
                font-size: 18px;
                line-height: 16px;
            }

            #stature-tracker-panel .st-body {
                display: flex;
                flex: 1 1 auto;
                flex-direction: column;
                min-height: 0;
            }

            #stature-tracker-panel .st-status {
                flex: 0 0 auto;
                padding: 9px 13px;
                color: #cccccc;
                font-size: 11px;
                border-bottom: 1px solid #383e47;
            }

            #stature-tracker-panel .st-controls {
                display: flex;
                flex: 0 0 auto;
                gap: 7px;
                padding: 9px;
            }

            #stature-tracker-panel select {
                flex: 1;
                min-width: 0;
                background: #343b46;
                color: white;
                border: 1px solid #59616e;
                border-radius: 5px;
                padding: 7px;
                font-size: 11px;
            }

            #stature-tracker-panel .st-price-count {
                flex: 0 0 auto;
                padding: 4px 12px 8px;
                color: #aab3bf;
                font-size: 11px;
            }

            #stature-tracker-panel .st-prices {
                flex: 1 1 auto;
                min-height: 0;
                overflow: auto;
                padding: 0 10px 10px;
            }

            #stature-tracker-panel .st-destination {
                padding: 8px 3px 5px;
                color: #8fc7ff;
                font-weight: bold;
                border-bottom: 1px solid #454b55;
            }

            #stature-tracker-panel .st-section {
                padding: 7px 4px 4px;
                margin-top: 5px;
                color: #e4c47a;
                font-size: 11px;
                font-weight: bold;
                text-transform: uppercase;
                letter-spacing: .5px;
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
                flex: 0 0 auto;
                padding: 8px 12px;
                background: #292f38;
                color: #9da8b5;
                font-size: 10px;
                text-align: center;
                border-top: 1px solid #454b55;
            }

            #stature-tracker-panel.st-minimized {
                width: auto !important;
                height: auto !important;
                min-width: 260px;
                min-height: 0;
                resize: none;
                overflow: hidden;
            }

            #stature-tracker-panel.st-minimized .st-body {
                display: none;
            }
        `;

        document.head.appendChild(style);
        document.body.appendChild(panel);

        // --------------------------------------------------
        // DRAGGABLE WINDOW
        // --------------------------------------------------

        const header = panel.querySelector('.st-header');

        let dragging = false;
        let dragOffsetX = 0;
        let dragOffsetY = 0;

        header.addEventListener('pointerdown', event => {
            if (event.target.closest('button')) return;
            if (event.button !== 0) return;

            dragging = true;

            const rect = panel.getBoundingClientRect();

            dragOffsetX = event.clientX - rect.left;
            dragOffsetY = event.clientY - rect.top;

            panel.style.right = 'auto';
            panel.style.bottom = 'auto';
            panel.style.left = rect.left + 'px';
            panel.style.top = rect.top + 'px';

            header.setPointerCapture(event.pointerId);
        });

        header.addEventListener('pointermove', event => {
            if (!dragging) return;

            const maxX = Math.max(
                0,
                window.innerWidth - panel.offsetWidth
            );

            const maxY = Math.max(
                0,
                window.innerHeight - panel.offsetHeight
            );

            const x = Math.max(
                0,
                Math.min(maxX, event.clientX - dragOffsetX)
            );

            const y = Math.max(
                0,
                Math.min(maxY, event.clientY - dragOffsetY)
            );

            panel.style.left = x + 'px';
            panel.style.top = y + 'px';
        });

        function stopDragging() {
            if (!dragging) return;

            dragging = false;
            saveWindowPosition();
        }

        header.addEventListener('pointerup', stopDragging);
        header.addEventListener('pointercancel', stopDragging);

        // --------------------------------------------------
        // MINIMISE / RESTORE
        // --------------------------------------------------

        const minimizeButton = document.getElementById(
            'stature-minimize-button'
        );

        function updateMinimizeState() {
            const minimized = panel.classList.contains('st-minimized');

            minimizeButton.textContent = minimized ? '+' : '−';
            minimizeButton.title = minimized
                ? 'Restore tracker'
                : 'Minimise tracker';

            GM_setValue('flock_window_minimized', minimized);
        }

        minimizeButton.addEventListener('click', () => {
            panel.classList.toggle('st-minimized');
            updateMinimizeState();
        });

        if (GM_getValue('flock_window_minimized', false)) {
            panel.classList.add('st-minimized');
            updateMinimizeState();
        }

        // Save resized dimensions.
        panel.addEventListener('pointerup', saveWindowSize);
        panel.addEventListener('mouseup', saveWindowSize);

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
                grouped[destination] = {
                    market: [],
                    contraband: [],
                    speciality_shop: []
                };
            }

            if (isContraband(price)) {
                grouped[destination].contraband.push(price);
            } else if (price.category === 'speciality_shop') {
                grouped[destination].speciality_shop.push(price);
            } else {
                grouped[destination].market.push(price);
            }
        });

        container.innerHTML = '';

        function addSection(destinationContainer, title, items) {
            if (!items.length) return;

            const heading = document.createElement('div');
            heading.className = 'st-section';
            heading.textContent = title;
            destinationContainer.appendChild(heading);

            items.forEach(price => {
                const item = document.createElement('div');
                item.className = 'st-item';

                const name = document.createElement('div');
                name.className = 'st-item-name';
                name.textContent = displayItemName(price);

                const prices = document.createElement('div');
                prices.className = 'st-item-prices';

                const buy = price.buyPrice == null
                    ? '—'
                    : '$' + Number(price.buyPrice).toLocaleString();

                const sell = price.sellPrice == null
                    ? '—'
                    : '$' + Number(price.sellPrice).toLocaleString();

                prices.textContent =
                    price.category === 'speciality_shop'
                        ? `Shop price: ${buy}`
                        : `Buy: ${buy}  |  Sell: ${sell}`;

                item.appendChild(name);
                item.appendChild(prices);
                destinationContainer.appendChild(item);
            });
        }

        Object.keys(grouped).sort().forEach(destination => {
            const destinationContainer = document.createElement('div');

            const heading = document.createElement('div');
            heading.className = 'st-destination';
            heading.textContent = destination;

            destinationContainer.appendChild(heading);

            addSection(
                destinationContainer,
                'Market',
                grouped[destination].market
            );

            addSection(
                destinationContainer,
                'Contraband',
                grouped[destination].contraband
            );

            addSection(
                destinationContainer,
                'Speciality Shop',
                grouped[destination].speciality_shop
            );

            container.appendChild(destinationContainer);
        });
    }

    // --------------------------------------------------
    // START TRACKER
    // --------------------------------------------------

    function start() {
        createPanel();

        scanAndUpload();
        refreshPrices();

        setInterval(scanAndUpload, SCAN_INTERVAL);

        setInterval(() => refreshPrices(false), REFRESH_INTERVAL);

        console.log('[Flock Tracker] Version 1.5 started.');
    }

    start();

})();
