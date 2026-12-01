// ==UserScript==
// @name         The Flock's Price Tracker
// @namespace    stature-price-tracker
// @version      2.0.0
// @description  Shows current-location trading opportunities and best resale destinations
// @match        https://playstature.com/travel.php*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      stature-price-tracker.onrender.com
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/NoOnedidit/stature-price-tracker/refs/heads/main/the-flocks-price-tracker.user.js
// @downloadURL  https://raw.githubusercontent.com/NoOnedidit/stature-price-tracker/refs/heads/main/the-flocks-price-tracker.user.js
// ==/UserScript==

(function () {
    'use strict';

    const API = 'https://stature-price-tracker.onrender.com';
    const SCAN_INTERVAL = 5000;
    const REFRESH_INTERVAL = 30000;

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
    let currentLocationPrices = [];
    let currentLocation = null;
    let historyRequestId = 0;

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

    function canonicalItemId(destination, item, itemName) {
        const destinationId = slug(destination);
        const name = normaliseItemName(itemName);

        if (destinationId === 'greyhaven' && name === 'smoked fish') {
            return 'smoked_fish';
        }

        return clean(item) || slug(itemName);
    }

    function isOldGreyhavenSmokedFishAlias(price) {
        const destination = slug(
            price.destinationName || price.destination
        );

        return destination === 'greyhaven' &&
            normaliseItemName(price.item) === 'seafood' &&
            normaliseItemName(price.itemName) === 'smoked fish';
    }

    function isContraband(price) {
        return CONTRABAND_ITEMS.includes(
            normaliseItemName(price.itemName || price.item)
        );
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
        if (value == null) return null;

        const text = clean(value);

        if (!text || /not sold here/i.test(text)) return null;

        if (/^[—–-]+$/.test(text)) return null;

        const currencyMatch = text.match(
            /[$£€]\s*([\d,]+(?:\.\d+)?)/
        );

        const match = currencyMatch || text.match(
            /([\d,]+(?:\.\d+)?)/
        );

        if (!match) return null;

        const parsed = Number(match[1].replace(/,/g, ''));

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

    function observationKey(price) {
        return [
            slug(price.destinationName || price.destination),
            normaliseItemName(price.itemName || price.item),
            price.category || 'market'
        ].join('_');
    }

    function observationTime(price) {
        const time = Date.parse(price.observedAt || '');
        return Number.isFinite(time) ? time : 0;
    }

    function formatObservedAt(price) {
        const time = observationTime(price);

        if (!time) return 'Time unavailable';

        return 'Updated ' + new Date(time).toLocaleString();
    }

    function keepNewestPrices(prices) {
        const unique = new Map();

        prices.forEach(price => {
            if (isExcludedGreyhavenItem(price)) return;
            if (isOldGreyhavenSmokedFishAlias(price)) return;

            if (price.buyPrice == null && price.sellPrice == null) return;

            const key = observationKey(price);
            const existing = unique.get(key);

            if (
                !existing ||
                observationTime(price) > observationTime(existing)
            ) {
                unique.set(key, price);
            }
        });

        return [...unique.values()];
    }

    function keepNewestObservations(observations) {
        const unique = new Map();

        observations.forEach(observation => {
            const key = observationKey(observation);
            unique.set(key, observation);
        });

        return [...unique.values()];
    }

    // --------------------------------------------------
    // COLLECT PRICES FROM CURRENT LOCATION
    // --------------------------------------------------

    function collectPrices() {
        const destination = getDestination();

        if (!destination) return [];

        const observations = [];

        // Market prices
        document.querySelectorAll('#market .tr-mrow').forEach(row => {
            const nameElement = row.querySelector('.tr-good b');
            const idElement = row.querySelector('input[name="good"]');

            // Some wanted-here listings do not have a hidden item ID.
            // Use the visible item name as a fallback.
            if (!nameElement) return;

            const itemName = clean(nameElement.textContent);

            const itemId = canonicalItemId(
                destination.id,
                idElement?.value || '',
                itemName
            );

            if (!itemId) return;

            const observation = {
                destination: destination.id,
                destinationName: destination.name,
                item: itemId,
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

            if (
                observation.buyPrice !== null ||
                observation.sellPrice !== null
            ) {
                observations.push(observation);
            }
        });

        // Speciality shop prices
        document.querySelectorAll('.tr-shop li').forEach(row => {
            const nameElement = row.querySelector('b');
            const idElement = row.querySelector('input[name="item"]');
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

            if (observation.buyPrice !== null) {
                observations.push(observation);
            }
        });

        return keepNewestObservations(observations);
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

                        if (response.status < 200 || response.status >= 300) {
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
    // SCAN AND UPLOAD
    // --------------------------------------------------

    async function scanAndUpload(manual = false) {
        if (scanInProgress) {
            if (manual) {
                setStatus('A scan is already running. Please wait...');
            }
            return;
        }

        scanInProgress = true;

        const manualButton = document.getElementById(
            'stature-manual-scan-button'
        );

        if (manualButton) {
            manualButton.disabled = true;
            manualButton.textContent = 'Scanning...';
        }

        try {
            const observations = collectPrices();

            currentLocationPrices = observations;
            currentLocation = getDestination();

            renderPrices();

            const changed = [];

            if (!observations.length) {
                setStatus(
                    'No prices found. Make sure the travel page has loaded.',
                    'error'
                );
                return;
            }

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

                if (manual || previous !== signature) {
                    changed.push({
                        ...observation,
                        _signature: signature,
                        _storageKey: key
                    });
                }
            });

            if (!changed.length) {
                setStatus(
                    `Automatic scan complete · ${observations.length} prices checked · No changes`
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
                throw new Error(
                    `Expected ${changed.length} saved prices, but API reported ${response.saved}.`
                );
            }

            changed.forEach(observation => {
                GM_setValue(
                    observation._storageKey,
                    observation._signature
                );
            });

            const time = new Date().toLocaleTimeString();

            setStatus(
                `${manual ? 'Manual scan' : 'Automatic scan'}: uploaded ${changed.length} price(s) at ${time}`,
                'success'
            );

            await refreshPrices(false);

        } catch (error) {
            console.error('[Flock Tracker] Scan error:', error);
            setStatus('Upload error: ' + error.message, 'error');
        } finally {
            scanInProgress = false;

            if (manualButton) {
                manualButton.disabled = false;
                manualButton.textContent = 'Manual Scan';
            }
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

            sharedPrices = keepNewestPrices(prices);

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

        if (!panel || panel.classList.contains('st-minimized')) return;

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
        if (document.getElementById('stature-tracker-panel')) return;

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
                Math.min(window.innerWidth - 100, Number(savedLeft))
            ) + 'px';

            panel.style.top = Math.max(
                0,
                Math.min(window.innerHeight - 60, Number(savedTop))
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
                    Starting tracker...
                </div>

                <div class="st-controls">
                    <div class="st-current-location" id="stature-current-location">
                        Detecting current location...
                    </div>

                    <button id="stature-refresh-button">
                        Refresh Prices
                    </button>

                    <button id="stature-manual-scan-button">
                        Manual Scan
                    </button>
                </div>

                <div class="st-search-wrap">
                    <input
                        type="search"
                        id="stature-item-search"
                        placeholder="Search an item (e.g. Smoked Fish)..."
                        autocomplete="off"
                    >
                    <div class="st-search-results" id="stature-search-results"></div>
                    <div class="st-history-results" id="stature-history-results"></div>
                </div>

                <div class="st-price-count" id="stature-price-count">
                    Loading current location...
                </div>

                <div class="st-prices" id="stature-shared-prices">
                    Loading...
                </div>

                <div class="st-footer">
                    Automatic scanning every 5 seconds · Manual Scan uploads immediately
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

            #stature-tracker-panel button:disabled {
                opacity: .55;
                cursor: wait;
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
                flex-wrap: wrap;
                gap: 7px;
                padding: 9px;
            }

            #stature-tracker-panel .st-current-location {
                flex: 1 1 100%;
                color: #8fc7ff;
                font-weight: bold;
                padding: 3px 1px;
            }

            #stature-tracker-panel .st-opportunity {
                padding: 8px 4px;
                border-bottom: 1px solid #353b44;
            }

            #stature-tracker-panel .st-opportunity-name {
                font-weight: bold;
                margin-bottom: 4px;
            }

            #stature-tracker-panel .st-opportunity-detail {
                color: #c4cbd4;
                font-size: 11px;
                line-height: 1.5;
            }

            #stature-tracker-panel .st-profit {
                color: #7ee787;
                font-weight: bold;
            }

            #stature-tracker-panel .st-loss {
                color: #ff9b9b;
                font-weight: bold;
            }

            #stature-tracker-panel .st-no-route {
                color: #aab3bf;
                font-size: 11px;
            }

            #stature-tracker-panel .st-search-wrap {
                flex: 0 0 auto;
                padding: 8px 10px 4px;
                border-bottom: 1px solid #383e47;
            }

            #stature-tracker-panel #stature-item-search {
                display: block;
                width: 100%;
                box-sizing: border-box;
                background: #343b46;
                color: #ffffff;
                border: 1px solid #59616e;
                border-radius: 5px;
                padding: 9px;
                font-size: 12px;
                outline: none;
            }

            #stature-tracker-panel #stature-item-search:focus {
                border-color: #8fc7ff;
            }

            #stature-tracker-panel .st-search-results {
                display: none;
                max-height: 190px;
                overflow: auto;
                margin-top: 6px;
            }

            #stature-tracker-panel .st-search-item {
                padding: 7px 3px;
                border-top: 1px solid #454b55;
            }

            #stature-tracker-panel .st-search-item-title {
                color: #8fc7ff;
                font-weight: bold;
                margin-bottom: 5px;
            }

            #stature-tracker-panel .st-search-heading {
                color: #e4c47a;
                font-size: 10px;
                font-weight: bold;
                text-transform: uppercase;
                margin: 6px 0 3px;
            }

            #stature-tracker-panel .st-search-row {
                display: flex;
                justify-content: space-between;
                gap: 8px;
                padding: 4px 2px;
                border-bottom: 1px solid #353b44;
                font-size: 11px;
            }

            #stature-tracker-panel .st-search-location {
                min-width: 0;
                overflow-wrap: anywhere;
                color: #d7dce3;
            }

            #stature-tracker-panel .st-search-detail {
                flex: 0 0 auto;
                text-align: right;
                color: #c4cbd4;
            }

            #stature-tracker-panel .st-search-best {
                color: #7ee787;
                font-weight: bold;
            }

            #stature-tracker-panel .st-search-time {
                display: block;
                color: #8793a1;
                font-size: 9px;
                margin-top: 2px;
            }

            #stature-tracker-panel .st-search-empty {
                color: #aab3bf;
                font-size: 11px;
                padding: 6px 2px;
            }

            #stature-tracker-panel .st-history-results {
                display: none;
                margin-top: 7px;
                border-top: 1px solid #59616e;
            }

            #stature-tracker-panel .st-history-dropdown {
                color: #e4c47a;
                font-size: 11px;
            }

            #stature-tracker-panel .st-history-dropdown summary {
                cursor: pointer;
                user-select: none;
                padding: 8px 3px;
                font-weight: bold;
                list-style-position: inside;
            }

            #stature-tracker-panel .st-history-dropdown summary:hover {
                color: #ffe0a0;
            }

            #stature-tracker-panel .st-history-content {
                max-height: 210px;
                overflow: auto;
                border-top: 1px solid #454b55;
            }

            #stature-tracker-panel .st-history-card {
                padding: 7px 3px;
                border-top: 1px solid #454b55;
            }

            #stature-tracker-panel .st-history-name {
                color: #8fc7ff;
                font-weight: bold;
                margin-bottom: 4px;
            }

            #stature-tracker-panel .st-history-line {
                display: flex;
                justify-content: space-between;
                gap: 8px;
                padding: 3px 1px;
                color: #c4cbd4;
                font-size: 10px;
            }

            #stature-tracker-panel .st-history-date {
                display: block;
                color: #8793a1;
                font-size: 9px;
                margin-top: 2px;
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

            #stature-tracker-panel .st-section {
                padding: 7px 4px 4px;
                margin-top: 5px;
                color: #e4c47a;
                font-size: 11px;
                font-weight: bold;
                text-transform: uppercase;
                letter-spacing: .5px;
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

        // DRAGGABLE WINDOW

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

            const maxX = Math.max(0, window.innerWidth - panel.offsetWidth);
            const maxY = Math.max(0, window.innerHeight - panel.offsetHeight);

            panel.style.left = Math.max(
                0,
                Math.min(maxX, event.clientX - dragOffsetX)
            ) + 'px';

            panel.style.top = Math.max(
                0,
                Math.min(maxY, event.clientY - dragOffsetY)
            ) + 'px';
        });

        function stopDragging() {
            if (!dragging) return;
            dragging = false;
            saveWindowPosition();
        }

        header.addEventListener('pointerup', stopDragging);
        header.addEventListener('pointercancel', stopDragging);

        // MINIMISE / RESTORE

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

        panel.addEventListener('pointerup', saveWindowSize);
        panel.addEventListener('mouseup', saveWindowSize);

        // BUTTONS

        document.getElementById(
            'stature-refresh-button'
        ).addEventListener('click', () => refreshPrices(true));

        document.getElementById(
            'stature-manual-scan-button'
        ).addEventListener('click', () => scanAndUpload(true));

        document.getElementById(
            'stature-item-search'
        ).addEventListener('input', () => {
            renderSearchResults();
            loadPriceHistory();
        });
    }

    // --------------------------------------------------
    // ITEM SEARCH AND PRICE RANKINGS
    // --------------------------------------------------

    function renderSearchResults() {
        const input = document.getElementById('stature-item-search');
        const results = document.getElementById('stature-search-results');

        if (!input || !results) return;

        const query = normaliseItemName(input.value);

        results.innerHTML = '';

        if (!query) {
            results.style.display = 'none';
            return;
        }

        results.style.display = 'block';

        const matches = sharedPrices.filter(price =>
            normaliseItemName(displayItemName(price)).includes(query)
        );

        if (!matches.length) {
            const empty = document.createElement('div');
            empty.className = 'st-search-empty';
            empty.textContent = 'No matching items in shared prices yet.';
            results.appendChild(empty);
            return;
        }

        const grouped = new Map();

        matches.forEach(price => {
            const key = normaliseItemName(displayItemName(price));
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key).push(price);
        });

        [...grouped.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .forEach(([, prices]) => {
                const itemName = displayItemName(prices[0]);
                const item = document.createElement('div');
                item.className = 'st-search-item';

                const title = document.createElement('div');
                title.className = 'st-search-item-title';
                title.textContent = itemName;
                item.appendChild(title);

                const buys = prices
                    .filter(price => price.buyPrice != null)
                    .sort((a, b) => Number(a.buyPrice) - Number(b.buyPrice));

                const sells = prices
                    .filter(price =>
                        price.category !== 'speciality_shop' &&
                        price.sellPrice != null
                    )
                    .sort((a, b) => Number(b.sellPrice) - Number(a.sellPrice));

                appendRanking(item, 'Cheapest places to buy', buys, 'buyPrice');
                appendRanking(item, 'Best places to sell', sells, 'sellPrice');

                results.appendChild(item);
            });
    }

    async function loadPriceHistory() {
        const input = document.getElementById('stature-item-search');
        const container = document.getElementById('stature-history-results');
        if (!input || !container) return;

        const query = clean(input.value);
        const requestId = ++historyRequestId;
        container.innerHTML = '';

        if (!query) {
            container.style.display = 'none';
            return;
        }

        container.style.display = 'block';

        const loading = document.createElement('div');
        loading.className = 'st-search-empty';
        loading.textContent = 'Loading historical highs and lows...';
        container.appendChild(loading);

        try {
            const response = await request(
                'GET',
                '/api/history?item=' + encodeURIComponent(query)
            );

            if (requestId !== historyRequestId) return;

            const history = Array.isArray(response.history)
                ? response.history
                : [];

            container.innerHTML = '';

            const dropdown = document.createElement('details');
            dropdown.className = 'st-history-dropdown';

            const summary = document.createElement('summary');
            summary.textContent = 'Show all-time buy/sell history';
            dropdown.appendChild(summary);

            const content = document.createElement('div');
            content.className = 'st-history-content';
            dropdown.appendChild(content);

            container.appendChild(dropdown);

            if (!history.length) {
                const empty = document.createElement('div');
                empty.className = 'st-search-empty';
                empty.textContent = 'No historical observations recorded for this item yet.';
                content.appendChild(empty);
                return;
            }

            history.forEach(record => {
                const card = document.createElement('div');
                card.className = 'st-history-card';

                const name = document.createElement('div');
                name.className = 'st-history-name';
                name.textContent =
                    `${record.itemName || record.item} · ` +
                    `${record.destinationName || record.destination} · ` +
                    `${record.category === 'speciality_shop' ? 'Speciality Shop' : 'Market'}`;

                card.appendChild(name);

                addHistoryLine(card, 'Lowest buy', record.buyLow);
                addHistoryLine(card, 'Highest buy', record.buyHigh);
                addHistoryLine(card, 'Lowest sell', record.sellLow);
                addHistoryLine(card, 'Highest sell', record.sellHigh);

                content.appendChild(card);
            });

        } catch (error) {
            if (requestId !== historyRequestId) return;

            container.innerHTML = '';

            const message = document.createElement('div');
            message.className = 'st-search-empty';
            message.textContent = 'Could not load history: ' + error.message;

            container.appendChild(message);
        }
    }

    function addHistoryLine(container, label, extreme) {
        if (!extreme || extreme.price == null) return;

        const row = document.createElement('div');
        row.className = 'st-history-line';

        const name = document.createElement('span');
        name.textContent = label;

        const value = document.createElement('span');
        value.textContent = formatPrice(extreme.price);
        value.style.textAlign = 'right';

        const date = document.createElement('span');
        date.className = 'st-history-date';

        const time = Date.parse(extreme.observedAt || '');

        date.textContent = Number.isFinite(time)
            ? new Date(time).toLocaleString()
            : 'Date unavailable';

        value.appendChild(date);

        row.appendChild(name);
        row.appendChild(value);
        container.appendChild(row);
    }

    function appendRanking(container, headingText, prices, priceField) {
        const heading = document.createElement('div');
        heading.className = 'st-search-heading';
        heading.textContent = headingText;

        container.appendChild(heading);

        if (!prices.length) {
            const empty = document.createElement('div');
            empty.className = 'st-search-empty';
            empty.textContent = 'No recorded prices.';
            container.appendChild(empty);
            return;
        }

        prices.forEach((price, index) => {
            const row = document.createElement('div');
            row.className = 'st-search-row';

            const location = document.createElement('div');
            location.className = 'st-search-location';

            location.textContent =
                (price.destinationName || price.destination || 'Unknown') +
                (price.category === 'speciality_shop'
                    ? ' · Speciality Shop'
                    : ' · Market');

            const detail = document.createElement('div');
            detail.className = 'st-search-detail';

            const amount = document.createElement('span');
            amount.textContent = formatPrice(price[priceField]);

            if (index === 0) {
                amount.className = 'st-search-best';
            }

            const timestamp = document.createElement('span');
            timestamp.className = 'st-search-time';
            timestamp.textContent = formatObservedAt(price);

            detail.appendChild(amount);
            detail.appendChild(timestamp);

            if (index === 0) {
                const best = document.createElement('span');
                best.className = 'st-search-best';
                best.textContent = '  BEST';
                detail.appendChild(best);
            }

            row.appendChild(location);
            row.appendChild(detail);
            container.appendChild(row);
        });
    }

    function formatPrice(value) {
        if (value == null || !Number.isFinite(Number(value))) return '—';

        return '£' + Number(value).toLocaleString();
    }

    // --------------------------------------------------
    // CURRENT LOCATION TRADING OPPORTUNITIES
    // --------------------------------------------------

    function renderPrices() {
        const container = document.getElementById(
            'stature-shared-prices'
        );

        const count = document.getElementById(
            'stature-price-count'
        );

        const locationLabel = document.getElementById(
            'stature-current-location'
        );

        if (!container || !count) return;

        renderSearchResults();

        currentLocation = getDestination() || currentLocation;

        if (locationLabel) {
            locationLabel.textContent = currentLocation
                ? `CURRENT LOCATION: ${currentLocation.name}`
                : 'Current location could not be detected';
        }

        if (!currentLocation) {
            count.textContent = 'Waiting for current location';

            container.textContent =
                'Open a destination market page to see available trading opportunities.';

            return;
        }

        const localPrices = currentLocationPrices.length
            ? currentLocationPrices
            : collectPrices();

        currentLocationPrices = localPrices;

        // Only include items that have an actual buy or sell price
        // at the currently visited location.
        const buyable = localPrices.filter(
            price => price.buyPrice != null
        );

        const sellable = localPrices.filter(
            price => price.sellPrice != null
        );

        count.textContent =
            `${buyable.length} buyable · ${sellable.length} sellable items available here`;

        container.innerHTML = '';

        // --------------------------------------------------
        // BUY HERE -> BEST PLACE TO SELL
        // --------------------------------------------------

        const buySection = document.createElement('div');

        const buyHeading = document.createElement('div');
        buyHeading.className = 'st-section';
        buyHeading.textContent = 'Buy here → best place to sell';

        buySection.appendChild(buyHeading);

        if (!buyable.length) {
            const empty = document.createElement('div');
            empty.className = 'st-no-route';
            empty.textContent = 'No items currently available to buy here.';

            buySection.appendChild(empty);
        }

        buyable
            .slice()
            .sort((a, b) =>
                displayItemName(a).localeCompare(displayItemName(b))
            )
            .forEach(localItem => {
                const itemName = displayItemName(localItem);
                const itemKey = normaliseItemName(itemName);
                const buyPrice = Number(localItem.buyPrice);

                // Find the highest recorded sell price at another location.
                const possibleSales = sharedPrices.filter(remote => {
                    return normaliseItemName(displayItemName(remote)) === itemKey &&
                        slug(remote.destinationName || remote.destination) !== currentLocation.id &&
                        remote.sellPrice != null &&
                        remote.category !== 'speciality_shop';
                });

                possibleSales.sort(
                    (a, b) => Number(b.sellPrice) - Number(a.sellPrice)
                );

                const best = possibleSales[0];

                const card = document.createElement('div');
                card.className = 'st-opportunity';

                const name = document.createElement('div');
                name.className = 'st-opportunity-name';
                name.textContent = itemName;

                card.appendChild(name);

                const detail = document.createElement('div');
                detail.className = 'st-opportunity-detail';
                detail.textContent = `Buy here: ${formatPrice(buyPrice)}`;

                card.appendChild(detail);

                const route = document.createElement('div');
                route.className = 'st-opportunity-detail';

                if (best) {
                    const profit = Number(best.sellPrice) - buyPrice;

                    route.textContent =
                        `Best sale: ${best.destinationName || best.destination} · ` +
                        `${formatPrice(best.sellPrice)} · `;

                    const profitSpan = document.createElement('span');

                    profitSpan.className = profit >= 0
                        ? 'st-profit'
                        : 'st-loss';

                    profitSpan.textContent =
                        `Profit per item: ${profit >= 0 ? '+' : ''}${formatPrice(profit)}`;

                    route.appendChild(profitSpan);

                    const updated = document.createElement('div');
                    updated.className = 'st-search-time';
                    updated.textContent =
                        `Destination price ${formatObservedAt(best).toLowerCase()}`;

                    card.appendChild(route);
                    card.appendChild(updated);

                } else {
                    route.className = 'st-no-route';
                    route.textContent =
                        'No sell price recorded at another location yet.';

                    card.appendChild(route);
                }

                buySection.appendChild(card);
            });

        container.appendChild(buySection);

        // --------------------------------------------------
        // ITEMS THAT CAN BE SOLD AT CURRENT LOCATION
        // --------------------------------------------------

        const sellSection = document.createElement('div');

        const sellHeading = document.createElement('div');
        sellHeading.className = 'st-section';
        sellHeading.textContent = 'Items you can sell here';

        sellSection.appendChild(sellHeading);

        if (!sellable.length) {
            const empty = document.createElement('div');
            empty.className = 'st-no-route';
            empty.textContent = 'No items currently wanted for sale here.';

            sellSection.appendChild(empty);
        }

        sellable
            .slice()
            .sort((a, b) =>
                displayItemName(a).localeCompare(displayItemName(b))
            )
            .forEach(localItem => {
                const card = document.createElement('div');
                card.className = 'st-opportunity';

                const name = document.createElement('div');
                name.className = 'st-opportunity-name';
                name.textContent = displayItemName(localItem);

                const detail = document.createElement('div');
                detail.className = 'st-opportunity-detail';
                detail.textContent =
                    `Sell here for: ${formatPrice(localItem.sellPrice)}`;

                card.appendChild(name);
                card.appendChild(detail);

                sellSection.appendChild(card);
            });

        container.appendChild(sellSection);

        // --------------------------------------------------
        // PROFIT CALCULATION NOTE
        // --------------------------------------------------

        const note = document.createElement('div');
        note.className = 'st-no-route';
        note.style.padding = '10px 4px';

        note.textContent =
            'Profit is calculated per item as the destination sell price minus the buy price here. It does not include travel costs or fees.';

        container.appendChild(note);
    }

    // --------------------------------------------------
    // START TRACKER
    // --------------------------------------------------

    function start() {
        createPanel();

        scanAndUpload(false);
        refreshPrices();

        setInterval(() => scanAndUpload(false), SCAN_INTERVAL);
        setInterval(() => refreshPrices(false), REFRESH_INTERVAL);

        console.log('[Flock Tracker] Version 2.0.0 started.');
    }

    start();

})();
