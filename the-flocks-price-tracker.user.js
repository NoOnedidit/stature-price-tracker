// ==UserScript==
// @name         The Flock's Price Tracker
// @namespace    stature-price-tracker
// @version      2.7.14
// @updateURL    https://raw.githubusercontent.com/NoOnedidit/stature-price-tracker/refs/heads/main/the-flocks-price-tracker.user.js
// @downloadURL  https://raw.githubusercontent.com/NoOnedidit/stature-price-tracker/refs/heads/main/the-flocks-price-tracker.user.js
// @description  Price Tracker
// @match        https://playstature.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      stature-price-tracker.onrender.com
// @connect      playstature.com
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const API = 'https://stature-price-tracker.onrender.com';
    const SCRIPT_VERSION = '2.7.14';
    const UPDATE_URL = 'https://github.com/NoOnedidit/stature-price-tracker/blob/main/the-flocks-price-tracker.user.js';
    const REFRESH_INTERVAL = 15 * 60 * 1000;
    const PLAYER_REPORT_INTERVAL = 60000;
    const HOSPITAL_CHECK_INTERVAL = 60000;
    const LAST_SCAN_KEY = 'flock_last_scan_v1';
    const ALLOWANCE_SNAPSHOT_KEY = 'flock_allowance_snapshot_v2';
    const STATURE_API = 'https://playstature.com/api/v1/';

    // Player-owned browser data must never be shared between registered STATURE accounts.
    // The verified player ID is assigned by /api/access/verify, not entered by the user.
    function playerScopedKey(baseKey) {
        const playerId = String(GM_getValue('flock_stature_player_id', '') || '').trim();
        const scope = playerId ? playerId.replace(/[^a-zA-Z0-9_-]/g, '_') : 'unregistered';
        return `${baseKey}::player:${scope}`;
    }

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
    let playerReportInProgress = false;
    let playerCounts = [];
    let playerCountsUpdatedAt = null;
    let priceAccessToken = GM_getValue('flock_price_access_token', null);
    let priceAccessExpiresAt = Number(GM_getValue('flock_price_access_expires_at', 0)) || 0;
    let priceAccessPromise = null;
    let hospitalCheckInProgress = false;
    let hospitalCheckIntervalId = null;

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

    // STATURE travel status can report the short city key 'kestrel',
    // while price observations use the full market destination name.
    function playerDestinationId(value) {
        const id = slug(value);
        return id === 'kestrel' ? 'kestrel_crossing' : id;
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

    // Format numeric prices consistently throughout the tracker.
    function formatPrice(value) {
        if (value == null || !Number.isFinite(Number(value))) return '—';
        return '£' + Number(value).toLocaleString('en-GB', {
            maximumFractionDigits: 2
        });
    }

    function getDestination() {
        const heading = document.querySelector(
            '#market .ct-panel-head h2'
        );

        if (!heading) return null;

        let name = clean(heading.textContent)
            .replace(/ market$/i, '')
            .replace(/ harbour$/i, '');

        // During travel the market heading can be formatted as
        // "Kestrel Crossing - Greyhaven". Prices on that page belong
        // to the destination after the final dash, not the departure city.
        if (/\s[-–—]\s/.test(name)) {
            name = clean(name.split(/\s[-–—]\s/).pop());
        }

        if (!name) return null;

        const destination = { name, id: slug(name) };
        GM_setValue(playerScopedKey('flock_last_logged_location'), destination);
        return destination;
    }

    function getCurrentOrLastDestination() {
        return getDestination() || GM_getValue(playerScopedKey('flock_last_logged_location'), null);
    }

    function observationKey(price) {
        return [
            slug(price.destinationName || price.destination),
            normaliseItemName(price.itemName || price.item),
            price.category || 'market'
        ].join('_');
    }

    function observationTime(price) {
        const time = Date.parse(price.observedAt || price.updatedAt || price.createdAt || '');
        return Number.isFinite(time) ? time : 0;
    }

    function formatObservedAt(price) {
    const time = observationTime(price);

    if (!time) return 'Time unavailable';

    return 'Updated ' + new Date(time).toISOString()
        .replace('T', ' ')
        .replace(/\.\d{3}Z$/, ' UTC');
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
        const destination = getCurrentOrLastDestination();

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

            const buyUnavailable = Boolean(
                buyElement?.querySelector('[title="Not sold here"], [disabled], [aria-disabled="true"]') ||
                /not sold here|out of stock|no stock|sold out|unavailable/i.test(buyElement?.textContent || '')
            );

            observation.buyPrice = buyUnavailable
                ? null
                : money(buyElement?.textContent);

            observation.sellPrice = money(sellElement?.textContent);
            observation.dailyAllowanceRemaining = parseDisplayedDailyAllowance(row.textContent || '');
            const orderMaximum = (row.textContent || '').match(/\bMax\s+(\d[\d,]*)\b/i);
            observation.purchaseMax = orderMaximum ? Math.max(0, Number(orderMaximum[1].replace(/,/g, ''))) : null;
            if (observation.dailyAllowanceRemaining !== null || observation.purchaseMax !== null) {
                storeDisplayedAllowance(destination.name, itemName, observation.dailyAllowanceRemaining, observation.purchaseMax);
            }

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

    // Convert API error payloads into readable messages. Some APIs return
    // structured objects in `error` or `message`; Error(object) becomes
    // the unhelpful string '[object Object]'.
    function errorText(error) {
        if (error === null || error === undefined) return 'Unknown error';
        if (typeof error === 'string') return error;
        if (typeof error === 'number' || typeof error === 'boolean') return String(error);
        if (error instanceof Error) return error.message || error.name || 'Unknown error';
        if (typeof error === 'object') {
            for (const key of ['message', 'error', 'detail', 'description', 'reason']) {
                const value = error[key];
                if (typeof value === 'string' && value.trim()) return value;
                if (value && typeof value === 'object') {
                    const nested = errorText(value);
                    if (nested && nested !== '[object Object]') return nested;
                }
            }
            try { return JSON.stringify(error); } catch (_) { return String(error); }
        }
        return String(error);
    }

    // --------------------------------------------------
    // API REQUEST
    // --------------------------------------------------

    function request(method, endpoint, data = null, authToken = null) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method,
                url: API + endpoint,
                headers: {
                    'Content-Type': 'application/json',
                    'X-Flock-Version': SCRIPT_VERSION,
                    ...(authToken ? { 'Authorization': `Bearer ${authToken}` } : {})
                },
                data: data ? JSON.stringify(data) : null,

                onload(response) {
                    try {
                        const result = JSON.parse(response.responseText);

                        if (response.status < 200 || response.status >= 300) {
                            const code = result.code || null;
                            const banMessage = code === 'PLAYER_BANNED'
                                ? 'Your account has been banned from using The Flock’s Price Tracker. Please contact Lamb [95] if you believe this restriction is a mistake.'
                                : code === 'ORG_BANNED'
                                    ? 'Your organisation has been banned from using The Flock’s Price Tracker. Please contact your organisation leader for more information.'
                                    : null;
                            const requestError = new Error(banMessage || errorText(result.error || result.message) || `HTTP ${response.status}`);
                            requestError.status = response.status;
                            requestError.code = code;
                            reject(requestError);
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
    // PRICE TRACKER ACCESS
    // --------------------------------------------------

    async function verifyPriceAccess(apiKey, persist = true) {
        const result = await request('POST', '/api/access/verify', { apiKey });
        if (!result.token || !result.expiresAt || result.playerId == null) {
            throw new Error('The tracker backend returned an incomplete access verification response.');
        }

        if (persist) {
            priceAccessToken = result.token;
            priceAccessExpiresAt = Number(result.expiresAt) * 1000;
            GM_setValue('flock_price_access_token', priceAccessToken);
            GM_setValue('flock_price_access_expires_at', priceAccessExpiresAt);
            GM_setValue('flock_stature_player_id', String(result.playerId));
            if (result.orgId != null) GM_setValue('flock_stature_org_id', String(result.orgId));
            updatePlayerRegistrationDisplay();
        }
        return result;
    }

    async function ensurePriceAccess(force = false) {
        const apiKey = GM_getValue('flock_stature_api_key', null);
        if (!apiKey) {
            throw new Error('A STATURE API key is required. Register one in Settings to use shared prices.');
        }

        if (!force && priceAccessToken && priceAccessExpiresAt > Date.now() + 60000) {
            return priceAccessToken;
        }

        if (priceAccessPromise) return priceAccessPromise;

        priceAccessPromise = (async () => {
            try {
                const result = await verifyPriceAccess(apiKey);
                return priceAccessToken;
            } catch (error) {
                if (error.code === 'organisation_blocked') {
                    priceAccessToken = null;
                    priceAccessExpiresAt = 0;
                    GM_setValue('flock_price_access_token', null);
                    GM_setValue('flock_price_access_expires_at', 0);
                }
                throw error;
            } finally {
                priceAccessPromise = null;
            }
        })();

        return priceAccessPromise;
    }

    async function priceRequest(method, endpoint, data = null) {
        let token = await ensurePriceAccess();
        try {
            return await request(method, endpoint, data, token);
        } catch (error) {
            if (error.status !== 401) throw error;
            token = await ensurePriceAccess(true);
            return request(method, endpoint, data, token);
        }
    }

    // --------------------------------------------------
    // PLAYER ACTIVITY
    // --------------------------------------------------

    function statureRequest(route, selections, apiKey) {
        return new Promise((resolve, reject) => {
            const url = `${STATURE_API}?route=${encodeURIComponent(route)}&selections=${encodeURIComponent(selections)}`;

            GM_xmlhttpRequest({
                method: 'GET',
                url,
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Accept': 'application/json'
                },
                onload(response) {
                    let result;
                    try {
                        result = JSON.parse(response.responseText);
                    } catch (error) {
                        reject(new Error('STATURE returned an unreadable response.'));
                        return;
                    }

                    if (response.status < 200 || response.status >= 300 || result.ok === false) {
                        reject(new Error(errorText(result.message || result.error) || `STATURE API HTTP ${response.status}`));
                        return;
                    }
                    resolve(result);
                },
                onerror() {
                    reject(new Error('Could not connect to the STATURE API.'));
                },
                ontimeout() {
                    reject(new Error('STATURE API request timed out.'));
                },
                timeout: 20000
            });
        });
    }

    function playerActivityMessage(message, type = 'normal') {
        const element = document.getElementById('stature-player-registration-status');
        if (!element) return;
        element.textContent = message;
        element.style.color = type === 'error'
            ? '#ff9b9b'
            : type === 'success'
                ? '#7ee787'
                : '#aab3bf';
    }

    function updatePlayerRegistrationDisplay() {
        const apiKey = GM_getValue('flock_stature_api_key', null);
        const playerId = GM_getValue('flock_stature_player_id', null);
        const registered = Boolean(apiKey && playerId);
        const form = document.getElementById('stature-player-registration-form');
        const info = document.getElementById('stature-player-registration-info');
        const updated = document.getElementById('stature-player-counts-updated');
        const changeButton = document.getElementById('stature-player-change-key-button');
        const editing = Boolean(form && form.dataset.editing === 'true');

        if (form) form.hidden = registered && !editing;
        if (info) {
            info.hidden = !registered;
            info.textContent = registered ? 'Connected' : '';
        }
        if (changeButton) changeButton.hidden = !registered || editing;
        const status = document.getElementById('stature-player-registration-status');
        if (status && !status.textContent.trim()) status.textContent = registered ? 'STATURE API connected' : 'STATURE API not connected';
        if (updated) updated.hidden = true;
        updateLastScanDisplay();
    }

    async function registerPlayerApiKey() {
        const input = document.getElementById('stature-player-api-key');
        const button = document.getElementById('stature-player-register-button');
        if (!input || !button) return;

        const apiKey = input.value.trim();
        if (!apiKey) {
            playerActivityMessage('Enter your STATURE API key first.', 'error');
            return;
        }

        button.disabled = true;
        button.textContent = 'Verifying key...';
        playerActivityMessage('The tracker backend is securely checking your API key, account and organisation with STATURE...');

        try {
            const result = await verifyPriceAccess(apiKey, false);
            // Commit the new key and access token only after verification succeeds.
            GM_setValue('flock_stature_api_key', apiKey);
            priceAccessToken = result.token;
            priceAccessExpiresAt = Number(result.expiresAt) * 1000;
            GM_setValue('flock_price_access_token', priceAccessToken);
            GM_setValue('flock_price_access_expires_at', priceAccessExpiresAt);
            GM_setValue('flock_stature_player_id', String(result.playerId));
            if (result.orgId != null) GM_setValue('flock_stature_org_id', String(result.orgId));
            input.value = '';
            const registrationForm = document.getElementById('stature-player-registration-form');
            if (registrationForm) registrationForm.dataset.editing = 'false';
            updatePlayerRegistrationDisplay();
            playerActivityMessage(
                `Access verified for ${result.organisationName || `organisation ${result.organisationId}`} · Player ${result.playerId}. Your API key is not stored by the tracker backend.`,
                'success'
            );

            await startFlockHospitalMonitoring();
            await reportPlayerStatus();
            await refreshPlayerCounts();
            await refreshPrices(false);
            await syncCompletedSales();
            await refreshTravelProfit();
        } catch (error) {
            playerActivityMessage(error.message || 'Could not register API key.', 'error');
        } finally {
            button.disabled = false;
            const registrationForm = document.getElementById('stature-player-registration-form');
            button.textContent = registrationForm && registrationForm.dataset.editing === 'true'
                ? 'Save New API Key'
                : 'Register API Key';
        }
    }

    async function reportPlayerStatus() {
        if (playerReportInProgress) return;

        const apiKey = GM_getValue('flock_stature_api_key', null);
        const playerId = GM_getValue('flock_stature_player_id', null);
        if (!apiKey || !playerId) return;

        playerReportInProgress = true;
        try {
            const result = await statureRequest('user', 'status', apiKey);
            const travel = result?.data?.status?.travel ?? null;
            const detectedLocation = getDestination();
            const lastLocation = detectedLocation || GM_getValue(playerScopedKey('flock_last_logged_location'), null);

            // Report the last market page location plus status.travel only. District data is never read or sent.
            const saved = await request('POST', '/api/player-status', {
                playerId: String(playerId),
                lastLocation: lastLocation?.id || null,
                travel: travel && typeof travel === 'object'
                    ? { city: travel.city, state: travel.state, departed: travel.departed, arrives: travel.arrives }
                    : null
            });

            const stamp = new Date().toISOString().replace('T', ' ').replace('Z', ' UTC');
            if (saved.travelling) {
                playerActivityMessage(`Reporting travel to ${saved.destination} · Last report ${stamp}`, 'success');
            } else {
                playerActivityMessage(`Location report updated · Last report ${stamp}`);
            }
        } catch (error) {
            playerActivityMessage(`Status report failed: ${errorText(error)}`, 'error');
        } finally {
            playerReportInProgress = false;
        }
    }

    // --------------------------------------------------
    // VETERINARY AID — automatic hospital monitoring for every verified Price Tracker user.
    // Runs while the member is online on any STATURE page. Treatability remains unknown.
    // --------------------------------------------------

    async function checkFlockHospitalStatus() {
        if (hospitalCheckInProgress) return;
        const apiKey = GM_getValue('flock_stature_api_key', null);
        if (!apiKey) return;

        hospitalCheckInProgress = true;
        try {
            const result = await statureRequest('user', 'status', apiKey);
            const status = result?.data?.status?.status;
            const state = String(status?.state || '').toLowerCase();
            if (state !== 'hospital' && state !== 'okay') {
                throw new Error(`Unsupported STATURE status: ${state || 'missing'}`);
            }
            const until = state === 'hospital' ? Number(status.until) : null;
            if (state === 'hospital' && (!Number.isSafeInteger(until) || until <= 0)) {
                throw new Error('STATURE returned hospital status without a valid release timestamp.');
            }
            await priceRequest('POST', '/api/hospital-status', { state, until });
        } catch (error) {
            console.warn('[Veterinary Aid] Hospital status check failed:', error.message || error);
        } finally {
            hospitalCheckInProgress = false;
        }
    }

    async function startFlockHospitalMonitoring() {
        const apiKey = GM_getValue('flock_stature_api_key', null);
        if (!apiKey) return;
        try {
            // Force a fresh verification so the signed token and organisation are current
            // even when the script is opened on a non-travel page.
            await ensurePriceAccess(true);
            await checkFlockHospitalStatus();
            if (!hospitalCheckIntervalId) {
                hospitalCheckIntervalId = setInterval(checkFlockHospitalStatus, HOSPITAL_CHECK_INTERVAL);
            }
            console.log('[Veterinary Aid] Automatic hospital monitoring active.');
        } catch (error) {
            console.warn('[Veterinary Aid] Could not start hospital monitoring:', error.message || error);
        }
    }

    function destinationLabel(destination) {
        const wantedId = playerDestinationId(destination);
        const matchingPrice = sharedPrices.find(price =>
            playerDestinationId(price.destinationName || price.destination) === wantedId
        );
        if (matchingPrice?.destinationName) return matchingPrice.destinationName;
        if (wantedId === 'kestrel_crossing') return 'Kestrel Crossing';
        return String(destination || 'Unknown')
            .split(/[_-]+/)
            .map(part => part ? part.charAt(0).toUpperCase() + part.slice(1) : '')
            .join(' ');
    }

    async function refreshPlayerCounts() {
        const apiKey = GM_getValue('flock_stature_api_key', null);
        const playerId = GM_getValue('flock_stature_player_id', null);

        // Shared player activity is only requested and displayed after local API-key registration.
        if (!apiKey || !playerId) {
            playerCounts = [];
            playerCountsUpdatedAt = null;
            updatePlayerRegistrationDisplay();
            renderLocations();
            return;
        }

        try {
            const result = await request('GET', '/api/player-status');
            playerCounts = Array.isArray(result.counts) ? result.counts : [];
            playerCountsUpdatedAt = result.asOf ? new Date(result.asOf) : new Date();
            renderPlayerCounts();
        } catch (error) {
            const updated = document.getElementById('stature-player-counts-updated');
            if (updated) {
                updated.hidden = false;
                updated.textContent = `Could not load player counts: ${error.message || 'API error'}`;
            }
        }
    }

    function renderPlayerCounts() {
        const updated = document.getElementById('stature-player-counts-updated');
        const registered = Boolean(
            GM_getValue('flock_stature_api_key', null) &&
            GM_getValue('flock_stature_player_id', null)
        );
        if (updated) {
            updated.hidden = !registered;
            updated.textContent = playerCountsUpdatedAt
                ? `Player counts updated ${playerCountsUpdatedAt.toISOString().replace('T', ' ').replace('Z', ' UTC')}`
                : 'Waiting for player reports...';
        }
        renderLocations();
    }

    // --------------------------------------------------
    // STATUS
    // --------------------------------------------------

    function updateLastScanDisplay() {
        const target = document.getElementById('stature-last-scan');
        if (!target) return;
        const saved = GM_getValue(playerScopedKey(LAST_SCAN_KEY), null);
        if (!saved || !saved.timestamp) {
            target.textContent = 'Never scanned · No location available';
            return;
        }
        const date = new Date(saved.timestamp);
        const dateText = `${String(date.getUTCDate()).padStart(2, '0')}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${date.getUTCFullYear()}`;
        const timeText = `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')} UTC`;
        target.textContent = `${timeText} · ${dateText} · ${saved.location || 'Location unavailable'}`;
    }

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

    async function scanAndUpload() {
        if (scanInProgress) {
            return;
        }

        scanInProgress = true;

        try {
            const observations = collectPrices();

            // Do not let an empty scan on a travel/non-market screen erase
            // the location's display data. renderPrices() will use shared
            // observations for the last known destination instead.
            currentLocationPrices = observations;
            currentLocation = getCurrentOrLastDestination();

            renderPrices();

            const changed = [];

            if (!observations.length) {
                const cachedCount = sharedPrices.filter(price =>
                    currentLocation &&
                    slug(price.destinationName || price.destination) === currentLocation.id
                ).length;
                setStatus(
                    cachedCount
                        ? `No live market rows · Showing ${cachedCount} latest shared price(s) for ${currentLocation.name}`
                        : 'No live market rows or shared prices are available for this location yet.',
                    cachedCount ? 'success' : 'error'
                );
                return;
            }

            observations.forEach(observation => {
                const key = playerScopedKey([
                    'stature_price_item',
                    observation.destination,
                    observation.item,
                    observation.category
                ].join('_'));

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
                GM_setValue(playerScopedKey(LAST_SCAN_KEY), { timestamp: Date.now(), location: currentLocation?.name || 'Unknown location' });
                updateLastScanDisplay();
                setStatus(`Scan complete · ${observations.length} prices checked · No changes`);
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

            const response = await priceRequest(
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

            GM_setValue(playerScopedKey(LAST_SCAN_KEY), { timestamp: Date.now(), location: currentLocation?.name || 'Unknown location' });
            updateLastScanDisplay();

            changed.forEach(observation => {
                GM_setValue(
                    observation._storageKey,
                    observation._signature
                );
            });

            const time = new Date().toLocaleTimeString();

            setStatus(
                `Uploaded ${changed.length} changed price(s) at ${time}`,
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
            const response = await priceRequest('GET', '/api/prices');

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
            GM_getValue('flock_window_width', 300)
        );

        // Start compact. Height is content-driven and grows only as needed.
        panel.style.width =
            `${Math.min(320, Math.max(260, savedWidth || 300))}px`;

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
                <span class="st-brand"><span class="st-eyebrow">FLOCK CLOCK · THE FLOCKHOUSE</span><strong>Price Tracker</strong></span>
                <div class="st-header-actions">
                    <button id="stature-settings-button" type="button" title="Settings" aria-label="Settings">⚙</button>
                    <button id="stature-minimize-button"
                        title="Minimise or restore tracker">−</button>
                </div>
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

                </div>

                <div class="st-search-wrap">
                    <input
                        type="search"
                        id="stature-item-search"
                        name="flock_item_search_query"
                        placeholder="Search an item (e.g. Smoked Fish)..."
                        autocomplete="off"
                        autocapitalize="off"
                        spellcheck="false"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        data-bwignore="true"
                        readonly
                    >
                    <div class="st-search-results" id="stature-search-results"></div>
                </div>

                <div class="st-tabs" role="tablist" aria-label="Price tracker sections">
                    <button class="st-tab-button active" type="button" data-tab="overview" role="tab" aria-selected="true">Overview</button>
                    <button class="st-tab-button" type="button" data-tab="locations" role="tab" aria-selected="false">Best Flips</button>
                    <button class="st-tab-button" type="button" data-tab="profits" role="tab" aria-selected="false">Profits</button>
                </div>

                <div class="st-tab-panel active" id="stature-tab-overview" role="tabpanel">
                    <div class="st-price-count" id="stature-price-count">
                        Loading current location...
                    </div>
                    <div class="st-prices" id="stature-shared-prices">
                        Loading...
                    </div>
                </div>

                <div class="st-tab-panel" id="stature-tab-locations" role="tabpanel">
                    <div class="st-locations-wrap" id="stature-locations-wrap"></div>
                </div>

                <div class="st-tab-panel" id="stature-tab-profits" role="tabpanel">
                    <div id="stature-travel-profit-section" class="st-cargo-section"></div>
                </div>

                <div class="st-tab-panel" id="stature-tab-settings" role="tabpanel">
                    <div class="st-player-panel st-settings-panel">
                        <div class="st-player-heading">STATURE API</div>
                        <div id="stature-player-registration-form">
                            <input type="password" id="stature-player-api-key" name="stature_api_registration_secret" autocomplete="new-password" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" placeholder="Paste your STATURE API key">
                            <button type="button" id="stature-player-register-button">Register API Key</button>
                        </div>
                        <div id="stature-player-registration-info" class="st-player-registration-info" hidden></div>
                        <div id="stature-player-registration-status" class="st-player-registration-status">Not connected</div>
                        <div id="stature-last-scan" class="st-player-updated">Never scanned · No location available</div>
                        <button type="button" id="stature-player-change-key-button" hidden>Change API Key</button>
                        <div class="st-player-heading" style="margin-top:14px">PROFIT CALCULATOR</div>
                        <label class="st-profit-setting" style="display:flex;align-items:center;gap:8px;margin:8px 0;cursor:pointer">
                            <input type="checkbox" id="stature-include-cargo-profit" checked>
                            <span>Include potential cargo profit (automatic cargo detection)</span>
                        </label>
                        <label class="st-profit-setting" style="display:flex;align-items:center;gap:8px;margin:8px 0;cursor:pointer">
                            <input type="checkbox" id="stature-show-unprofitable-locations">
                            <span>Show unprofitable locations (display potential loss)</span>
                        </label>
                        <div id="stature-manual-cargo-setting" hidden style="margin-top:8px">
                            <label for="stature-manual-max-cargo" style="display:block;margin-bottom:5px">Your max cargo capacity</label>
                            <input type="number" id="stature-manual-max-cargo" min="1" step="1" inputmode="numeric" placeholder="Enter maximum cargo" style="width:100%;box-sizing:border-box">
                            <div class="st-player-updated">Enter your maximum cargo amount. This value is used instead of automatic cargo detection.</div>
                        </div>
                    </div>
                </div>

                <div class="st-footer">
                    Automatic scan on travel pages · Shared prices refresh every 15 minutes
                </div>
            </div>
        `;

        const style = document.createElement('style');

        style.textContent = `
            #stature-tracker-panel {
                --st-bg:#171d19; --st-panel:#222b24; --st-line:#465849;
                --st-muted:#d0dacb; --st-text:#f0f5ed; --st-green:#b6e0ad;
                position:fixed; right:15px; bottom:15px; z-index:999999;
                display:flex; flex-direction:column; width:min(420px,92vw);
                min-width:min(320px,92vw); min-height:0; max-width:92vw;
                max-height:82vh; height:auto; resize:none; overflow:hidden;
                box-sizing:border-box;
                background:radial-gradient(ellipse at 12% 0%,#304432 0,transparent 40%),linear-gradient(180deg,#171d19 0,#202a22 100%);
                color:var(--st-text); border:1px solid var(--st-line);
                border-radius:18px; box-shadow:0 12px 30px #080d0980;
                font-family:system-ui,-apple-system,Segoe UI,sans-serif;
                font-size:13px; line-height:1.5;
            }

            #stature-tracker-panel .st-header {
                touch-action: none;
                cursor: move;
                display: flex;
                flex: 0 0 auto;
                justify-content: space-between;
                align-items: center;
                gap: 10px;
                padding: 7px 9px;
                background: #222b24;
                border-bottom: 1px solid #465849;
                cursor: move;
                user-select: none;
                touch-action: none;
            }

            #stature-tracker-panel .st-brand { display:flex; flex-direction:column; gap:1px; pointer-events:none; }
            #stature-tracker-panel .st-eyebrow { color:#c5e5b9; font-size:9px; font-weight:850; letter-spacing:.13em; }
            #stature-tracker-panel .st-header strong { color:#f5f8f2; font-size:17px; font-weight:850; letter-spacing:-.035em; line-height:1.2; pointer-events:none; }

            #stature-tracker-panel button {
                background: #19221b;
                color: white;
                border: 1px solid #607363;
                border-radius: 10px;
                padding: 8px 11px;
                font-size: 11px;
                font-weight: 700;
                cursor: pointer;
            }

            #stature-tracker-panel button:hover {
                background: #46515f;
            }

            #stature-tracker-panel button:disabled {
                opacity: .55;
                cursor: wait;
            }

            #stature-tracker-panel .st-header-actions {
                display: flex;
                align-items: center;
                gap: 6px;
            }

            #stature-tracker-panel #stature-settings-button {
                min-width: 28px;
                font-size: 17px;
                line-height: 16px;
            }

            #stature-tracker-panel #stature-minimize-button {
                min-width: 28px;
                font-size: 18px;
                line-height: 16px;
            }

            #stature-tracker-panel .st-body {
                display: flex;
                flex: 0 1 auto;
                flex-direction: column;
                min-height: 0;
            }

            #stature-tracker-panel .st-status {
                flex: 0 0 auto;
                padding: 5px 9px;
                color: #d0dacb;
                font-size: 11px;
                border-bottom: 1px solid #465849;
            }

            #stature-tracker-panel .st-controls {
                display: flex;
                flex: 0 0 auto;
                flex-wrap: wrap;
                gap: 5px;
                padding: 5px 8px;
            }

            #stature-tracker-panel .st-current-location {
                flex: 1 1 100%;
                color: #b6e0ad;
                font-weight: bold;
                padding: 1px;
                font-size: 11px;
            }

            #stature-tracker-panel .st-tabs {
                display: flex;
                flex: 0 0 auto;
                gap: 3px;
                padding: 4px 7px 0;
                border-bottom: 1px solid #465849;
                background: #222b24;
            }

            #stature-tracker-panel .st-tab-button {
                flex: 1 1 0;
                padding: 6px 3px;
                border: 1px solid transparent;
                border-bottom: 0;
                border-radius: 5px 5px 0 0;
                background: transparent;
                color: #d0dacb;
                font-size: 10px;
                white-space: nowrap;
            }

            #stature-tracker-panel .st-tab-button.active {
                background: #171d19;
                border-color: #607363;
                color: #b6e0ad;
                font-weight: bold;
            }

            #stature-tracker-panel .st-tab-panel {
                display: none;
                flex: 0 1 auto;
                flex-direction: column;
                min-height: 0;
                max-height: 62vh;
                overflow: auto;
            }

            #stature-tracker-panel .st-tab-panel.active {
                display: flex;
            }

            #stature-tracker-panel .st-prices {
                flex: 0 1 auto;
                max-height: 58vh;
                overflow: auto;
            }

            #stature-tracker-panel .st-player-panel {
                padding: 9px 10px;
                margin: 6px;
                border: 1px solid #465849;
                border-radius: 7px;
                flex: 0 0 auto;
            }

            #stature-tracker-panel .st-settings-panel {
                max-width: 520px;
            }

            #stature-tracker-panel [hidden] {
                display: none !important;
            }

            #stature-tracker-panel .st-player-heading {
                color: #b6e0ad;
                font-weight: bold;
                margin: 0 0 4px;
                font-size: 11px;
            }

            #stature-tracker-panel .st-player-description,
            #stature-tracker-panel .st-player-registration-info,
            #stature-tracker-panel .st-player-registration-status,
            #stature-tracker-panel .st-player-updated {
                color: #d0dacb;
                font-size: 10px;
                line-height: 1.5;
                margin: 3px 0 5px;
            }

            #stature-tracker-panel #stature-player-registration-form {
                display: flex;
                align-items: stretch;
                gap: 6px;
                margin: 5px 0;
            }

            #stature-tracker-panel #stature-player-api-key {
                display: block;
                flex: 1 1 auto;
                min-width: 0;
                box-sizing: border-box;
                background: #19221b;
                color: #fff;
                border: 1px solid #607363;
                border-radius: 5px;
                padding: 7px;
                margin: 0;
                font-size: 11px;
            }

            #stature-tracker-panel #stature-player-register-button {
                flex: 0 0 auto;
                width: auto;
                padding: 7px 10px;
                border: 1px solid #527b9e;
                border-radius: 5px;
                background: #31516b;
                color: #fff;
                cursor: pointer;
            }

            #stature-tracker-panel #stature-player-register-button:disabled {
                opacity: .6;
                cursor: wait;
            }

            #stature-tracker-panel #stature-player-change-key-button {
                width: auto;
                padding: 6px 9px;
                margin: 3px 0 5px;
                border: 1px solid #607363;
                border-radius: 5px;
                background: #19221b;
                color: #fff;
                font-size: 10px;
                cursor: pointer;
            }

            @media (max-width: 420px) {
                #stature-tracker-panel #stature-player-registration-form {
                    flex-wrap: wrap;
                }
                #stature-tracker-panel #stature-player-register-button {
                    width: 100%;
                }
            }

            #stature-tracker-panel .st-player-count-heading {
                margin-top: 16px;
                padding-top: 10px;
                border-top: 1px solid #465849;
            }

            #stature-tracker-panel .st-player-count-row {
                display: flex;
                justify-content: space-between;
                gap: 8px;
                padding: 9px 3px;
                border-bottom: 1px solid #465849;
                font-size: 11px;
            }

            #stature-tracker-panel .st-player-destination {
                color: #f0f5ed;
            }

            #stature-tracker-panel .st-player-count {
                color: #b6e0ad;
                white-space: nowrap;
            }

            #stature-tracker-panel .st-player-empty {
                color: #d0dacb;
                font-size: 11px;
                padding: 8px 3px;
            }

            #stature-tracker-panel .st-opportunity {
                padding: 8px 4px;
                border-bottom: 1px solid #465849;
            }

            #stature-tracker-panel .st-opportunity-name {
                font-weight: bold;
                margin-bottom: 4px;
            }

            #stature-tracker-panel .st-opportunity-detail {
                color: #d0dacb;
                font-size: 11px;
                line-height: 1.5;
            }

            #stature-tracker-panel .st-profit {
                color: #b6e0ad;
                font-weight: bold;
            }

            #stature-tracker-panel .st-loss {
                color: #ffaaa0;
                font-weight: bold;
            }

            #stature-tracker-panel .st-no-route {
                color: #d0dacb;
                font-size: 11px;
            }

            #stature-tracker-panel .st-search-wrap {
                flex: 0 0 auto;
                padding: 5px 8px 3px;
                border-bottom: 1px solid #465849;
            }

            #stature-tracker-panel #stature-item-search {
                display: block;
                width: 100%;
                box-sizing: border-box;
                background: #19221b;
                color: #f0f5ed;
                border: 1px solid #607363;
                border-radius: 5px;
                padding: 7px;
                font-size: 11px;
                outline: none;
            }

            #stature-tracker-panel #stature-item-search:focus {
                border-color: #b6e0ad;
            }

            #stature-tracker-panel .st-search-results {
                display: none;
                max-height: 190px;
                overflow: auto;
                margin-top: 6px;
            }

            #stature-tracker-panel .st-search-item {
                padding: 7px 3px;
                border-top: 1px solid #465849;
            }

            #stature-tracker-panel .st-search-item-title {
                color: #b6e0ad;
                font-weight: bold;
                margin-bottom: 5px;
            }

            #stature-tracker-panel .st-search-heading {
                color: #c5e5b9;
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
                border-bottom: 1px solid #465849;
                font-size: 11px;
            }

            #stature-tracker-panel .st-search-location {
                min-width: 0;
                overflow-wrap: anywhere;
                color: #edf3e9;
            }

            #stature-tracker-panel .st-search-detail {
                flex: 0 0 auto;
                text-align: right;
                color: #d0dacb;
            }

            #stature-tracker-panel .st-search-best {
                color: #b6e0ad;
                font-weight: bold;
            }

            #stature-tracker-panel .st-search-time {
                display: block;
                color: #b3c0b0;
                font-size: 9px;
                margin-top: 2px;
            }

            #stature-tracker-panel .st-search-empty {
                color: #d0dacb;
                font-size: 11px;
                padding: 6px 2px;
            }

            #stature-tracker-panel .st-locations-wrap {
                flex: 0 1 auto;
                min-height: 0;
                max-height: 58vh;
                overflow: auto;
                padding: 5px 7px 7px;
            }

            #stature-tracker-panel .st-locations-dropdown {
                border: 1px solid #465849;
                border-radius: 5px;
                background: #222b24;
                color: #c5e5b9;
                font-size: 11px;
            }

            #stature-tracker-panel .st-locations-dropdown > summary {
                cursor: pointer;
                user-select: none;
                padding: 9px;
                font-weight: bold;
                list-style-position: inside;
            }

            #stature-tracker-panel .st-locations-content {
                overflow: visible;
                padding: 0;
            }

            #stature-tracker-panel .st-location-group {
                border-bottom: 1px solid #465849;
                padding: 3px 0;
            }

            #stature-tracker-panel .st-location-toggle {
                display: block;
                width: 100%;
                border: 0;
                background: transparent;
                color: #b6e0ad;
                cursor: pointer;
                text-align: left;
                font: inherit;
                font-weight: bold;
                padding: 9px 6px;
                min-height: 38px;
                touch-action: manipulation;
            }
            #stature-tracker-panel .st-location-toggle:focus-visible {
                outline: 2px solid #b6e0ad;
                outline-offset: 2px;
            }
            #stature-tracker-panel .st-location-content[hidden] { display: none !important; }

            #stature-tracker-panel .st-location-category {
                color: #c5e5b9;
                font-size: 10px;
                font-weight: bold;
                text-transform: uppercase;
                padding: 6px 2px 3px;
            }

            #stature-tracker-panel .st-location-price-row {
                display: flex;
                justify-content: space-between;
                gap: 8px;
                padding: 4px 2px;
                border-top: 1px solid #465849;
                font-size: 10px;
            }

            #stature-tracker-panel .st-location-item {
                min-width: 0;
                overflow-wrap: anywhere;
                color: #edf3e9;
            }

            #stature-tracker-panel .st-location-values {
                flex: 0 0 auto;
                text-align: right;
                color: #d0dacb;
                white-space: nowrap;
            }

            #stature-tracker-panel .st-location-updated {
                display: block;
                color: #b3c0b0;
                font-size: 9px;
                margin-top: 2px;
            }

            #stature-tracker-panel .st-price-count { flex:0 0 auto; display:flex; align-items:center; margin:9px 10px 7px; padding:9px 11px; color:#d0dacb; font-size:11px; font-weight:750; border:1px solid #465849; border-radius:11px; background:rgba(34,43,36,.88); }

            #stature-tracker-panel .st-prices {
                flex: 0 1 auto;
                min-height: 0;
                max-height: 58vh;
                overflow: auto;
                padding: 0 8px 7px;
            }

            #stature-tracker-panel .st-section {
                padding: 7px 4px 4px;
                margin-top: 5px;
                color: #c5e5b9;
                font-size: 11px;
                font-weight: bold;
                text-transform: uppercase;
                letter-spacing: .5px;
            }

            #stature-tracker-panel .st-footer {
                flex: 0 0 auto;
                padding: 5px 8px;
                background: #222b24;
                color: #d0dacb;
                font-size: 10px;
                text-align: center;
                border-top: 1px solid #465849;
            }

            #stature-tracker-panel.st-minimized {
                width: auto !important;
                height: auto !important;
                min-width: 0;
                min-height: 0;
                max-width: 88vw;
                resize: none;
                overflow: hidden;
                border-radius: 20px;
            }

            #stature-tracker-panel.st-minimized .st-body,
            #stature-tracker-panel.st-minimized #stature-settings-button {
                display: none;
            }

            #stature-tracker-panel.st-minimized .st-header {
                padding: 5px 7px;
                gap: 7px;
            }

            #stature-tracker-panel.st-minimized .st-header strong {
                font-size: 12px;
            }
        `;

        document.head.appendChild(style);
        document.body.appendChild(panel);

        // DRAGGABLE WINDOW

        const header = panel.querySelector('.st-header');

        let dragging = false;
        let dragMoved = false;
        let dragStartX = 0;
        let dragStartY = 0;
        let dragOffsetX = 0;
        let dragOffsetY = 0;
        let suppressMinimizeClick = false;

        header.style.touchAction = 'none';
        header.style.cursor = 'move';

        header.addEventListener('pointerdown', event => {
            // Never start a drag from a button. In the minimized state,
            // pointer capture on the header can retarget the click away from
            // the + restore button and prevent its click handler from firing.
            if (event.target.closest('button')) return;
            if (event.button !== 0) return;

            const rect = panel.getBoundingClientRect();
            dragging = true;
            dragMoved = false;
            dragStartX = event.clientX;
            dragStartY = event.clientY;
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
            if (Math.abs(event.clientX - dragStartX) + Math.abs(event.clientY - dragStartY) > 4) {
                dragMoved = true;
            }
            if (!dragMoved) return;

            const maxX = Math.max(0, window.innerWidth - panel.offsetWidth);
            const maxY = Math.max(0, window.innerHeight - panel.offsetHeight);
            panel.style.left = Math.max(0, Math.min(maxX, event.clientX - dragOffsetX)) + 'px';
            panel.style.top = Math.max(0, Math.min(maxY, event.clientY - dragOffsetY)) + 'px';
        });

        function stopDragging(event) {
            if (!dragging) return;
            dragging = false;
            if (dragMoved) {
                suppressMinimizeClick = true;
                event?.preventDefault();
                saveWindowPosition();
            }
        }

        header.addEventListener('pointerup', stopDragging);
        header.addEventListener('pointercancel', stopDragging);
        document.getElementById('stature-minimize-button').addEventListener('click', event => {
            if (!suppressMinimizeClick) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            suppressMinimizeClick = false;
        }, true);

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
        ).addEventListener('click', async () => {
            // Refresh shared prices and the profit calculator together.
            await refreshPrices(true);
            await syncCompletedSales();
            await refreshTravelProfit();
        });

        document.getElementById(
            'stature-player-register-button'
        ).addEventListener('click', registerPlayerApiKey);

        document.getElementById('stature-player-change-key-button').addEventListener('click', () => {
            const form = document.getElementById('stature-player-registration-form');
            const input = document.getElementById('stature-player-api-key');
            const button = document.getElementById('stature-player-register-button');
            if (!form || !input || !button) return;
            form.dataset.editing = 'true';
            button.textContent = 'Save New API Key';
            updatePlayerRegistrationDisplay();
            input.focus();
        });

        const includeCargoProfit = document.getElementById('stature-include-cargo-profit');
        const manualCargoSetting = document.getElementById('stature-manual-cargo-setting');
        const manualCargoInput = document.getElementById('stature-manual-max-cargo');
        const showUnprofitableLocations = document.getElementById('stature-show-unprofitable-locations');
        includeCargoProfit.checked = GM_getValue('flock_include_potential_cargo_profit', true) !== false;
        showUnprofitableLocations.checked = GM_getValue('flock_show_unprofitable_locations', false) === true;
        manualCargoInput.value = GM_getValue('flock_manual_max_cargo', '') || '';
        const updateCargoSettingVisibility = () => {
            manualCargoSetting.hidden = includeCargoProfit.checked;
        };
        const refreshCargoDependentViews = () => {
            renderPrices();
            renderLocations();
        };
        updateCargoSettingVisibility();
        includeCargoProfit.addEventListener('change', () => {
            GM_setValue('flock_include_potential_cargo_profit', includeCargoProfit.checked);
            updateCargoSettingVisibility();
            refreshCargoDependentViews();
        });
        manualCargoInput.addEventListener('input', () => {
            const value = manualCargoInput.value.trim();
            GM_setValue('flock_manual_max_cargo', value);
            refreshCargoDependentViews();
        });
        showUnprofitableLocations.addEventListener('change', () => {
            GM_setValue('flock_show_unprofitable_locations', showUnprofitableLocations.checked);
            const locations = document.getElementById('stature-locations-wrap');
            if (locations) delete locations.dataset.priceSignature;
            renderLocations();
        });

        const itemSearchInput = document.getElementById('stature-item-search');

        // Keep browser/password-manager autofill away from the item search field.
        // It is readonly until the user deliberately focuses it, then behaves normally.
        itemSearchInput.addEventListener('focus', () => {
            itemSearchInput.removeAttribute('readonly');
        }, { once: true });

        itemSearchInput.addEventListener('input', () => {
            renderSearchResults();
        });

        let tabBeforeSettings = 'overview';

        function activateTrackerTab(tab) {
            panel.querySelectorAll('.st-tab-button').forEach(tabButton => {
                const active = tabButton.dataset.tab === tab;
                tabButton.classList.toggle('active', active);
                tabButton.setAttribute('aria-selected', active ? 'true' : 'false');
            });
            panel.querySelectorAll('.st-tab-panel').forEach(tabPanel => {
                tabPanel.classList.toggle('active', tabPanel.id === `stature-tab-${tab}`);
            });
            if (tab === 'profits') refreshTravelProfit();
            if (tab === 'settings') updatePlayerRegistrationDisplay();
            if (tab === 'locations') {
                updatePlayerRegistrationDisplay();
                // Always fetch the newest shared observations when Best Flips
                // is opened. This supplements (but does not replace) the
                // 15-minute background refresh and the manual refresh button.
                refreshPrices(false);
                renderLocations();
                refreshPlayerCounts();
            }
        }

        panel.querySelectorAll('.st-tab-button').forEach(button => {
            button.addEventListener('click', () => activateTrackerTab(button.dataset.tab));
        });

        document.getElementById('stature-settings-button').addEventListener('click', () => {
            const settingsPanel = document.getElementById('stature-tab-settings');
            if (settingsPanel.classList.contains('active')) {
                activateTrackerTab(tabBeforeSettings);
            } else {
                const activePanel = panel.querySelector('.st-tab-panel.active');
                const activeTab = activePanel?.id.replace('stature-tab-', '') || 'overview';
                if (activeTab !== 'settings') tabBeforeSettings = activeTab;
                activateTrackerTab('settings');
            }
        });
    }

    // --------------------------------------------------
    // ITEM SEARCH AND PRICE RANKINGS
    // --------------------------------------------------

    function appendRanking(parent, headingText, prices, priceField) {
        const section = document.createElement('div');
        const heading = document.createElement('div');
        heading.className = 'st-search-heading';
        heading.textContent = headingText;
        section.appendChild(heading);

        if (!prices.length) {
            const empty = document.createElement('div');
            empty.className = 'st-search-empty';
            empty.textContent = 'No recorded prices.';
            section.appendChild(empty);
            parent.appendChild(section);
            return;
        }

        prices.forEach((price, index) => {
            const row = document.createElement('div');
            row.className = 'st-search-row';

            const location = document.createElement('div');
            location.className = 'st-search-location';
            location.textContent = clean(
                price.destinationName || price.destination || 'Unknown location'
            );

            const detail = document.createElement('div');
            detail.className = 'st-search-detail';
            if (index === 0) detail.classList.add('st-search-best');
            detail.textContent = formatPrice(price[priceField]);

            row.append(location, detail);

            const updatedAt = price.observedAt || price.updatedAt || price.createdAt;
            if (updatedAt) {
                const timestamp = new Date(updatedAt);
                if (!Number.isNaN(timestamp.getTime())) {
                    const time = document.createElement('span');
                    time.className = 'st-search-time';
                    time.textContent = `Updated ${timestamp.toLocaleString('en-GB')}`;
                    location.appendChild(time);
                }
            }

            section.appendChild(row);
        });

        parent.appendChild(section);
    }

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

    // --------------------------------------------------
    // COLLAPSIBLE ALL-LOCATIONS PRICE LIST
    // --------------------------------------------------

    function renderLocations() {
        const container = document.getElementById('stature-locations-wrap');
        if (!container) return;

        const hasPlayerAccess = Boolean(
            GM_getValue('flock_stature_api_key', null) &&
            GM_getValue('flock_stature_player_id', null)
        );
        // /api/prices contains observations from many visits. Keep exactly the
        // newest observation for each destination + item + category before
        // calculating flips, so an old price cannot create a stale opportunity.
        const latestPrices = keepNewestPrices(sharedPrices);
        const signature = JSON.stringify({
            prices: latestPrices.map(price => ({
                destination: price.destinationName || price.destination,
                item: displayItemName(price),
                category: price.category,
                buyPrice: price.buyPrice,
                sellPrice: price.sellPrice,
                observedAt: observationTime(price)
            })),
            allowance: getAllowanceSnapshot(),
            cargo: getCargoCapacity(),
            showUnprofitable: GM_getValue('flock_show_unprofitable_locations', false) === true
        });

        if (container.dataset.priceSignature === signature) {
            container.querySelectorAll('.st-location-group').forEach(group => {
                const id = group.dataset.locationId;
                const counts = playerCounts.find(item => playerDestinationId(item.destination) === id) || {};
                const toggle = group.querySelector('.st-location-toggle');
                if (toggle) {
                    const expanded = group.dataset.expanded === 'true';
                    toggle.textContent = `${expanded ? '▾' : '▸'} ${group.dataset.locationName} · ${group.dataset.itemCount} flip(s)` +
                        (hasPlayerAccess ? ` · ${Number(counts.arrivals || 0)} players` : '');
                    toggle.setAttribute('aria-expanded', String(expanded));
                }
            });
            return;
        }

        const previousScrollTop = container.scrollTop;
        const expandedLocations = new Set(
            [...container.querySelectorAll('.st-location-group[data-expanded="true"]')]
                .map(group => group.dataset.locationId).filter(Boolean)
        );
        container.innerHTML = '';

        const byLocation = new Map();
        latestPrices.forEach(price => {
            if (price.category === 'speciality_shop') return;
            const locationId = slug(price.destinationName || price.destination);
            if (!locationId) return;
            if (!byLocation.has(locationId)) {
                byLocation.set(locationId, {
                    id: locationId,
                    name: price.destinationName || price.destination || 'Unknown location',
                    prices: []
                });
            }
            byLocation.get(locationId).prices.push(price);
        });

        function bestOtherSale(buyPrice) {
            const itemKey = normaliseItemName(displayItemName(buyPrice));
            const categoryKey = isContraband(buyPrice) ? 'contraband' : 'market';
            const buyLocationId = slug(buyPrice.destinationName || buyPrice.destination);
            return latestPrices
                .filter(candidate => {
                    if (candidate.category === 'speciality_shop' || candidate.sellPrice == null) return false;
                    if (slug(candidate.destinationName || candidate.destination) === buyLocationId) return false;
                    return normaliseItemName(displayItemName(candidate)) === itemKey &&
                        (isContraband(candidate) ? 'contraband' : 'market') === categoryKey;
                })
                .sort((a, b) => Number(b.sellPrice) - Number(a.sellPrice))[0] || null;
        }

        // Profitable opportunities are always shown. Loss-making locations are
        // included only when the user enables the setting; for those locations,
        // the best flip is the one with the smallest potential loss.
        const showUnprofitable = GM_getValue('flock_show_unprofitable_locations', false) === true;
        const opportunitiesByLocation = [];
        for (const location of byLocation.values()) {
            const candidates = location.prices
                .filter(price => price.buyPrice != null && Number(price.buyPrice) > 0)
                .filter(price => getRemainingDailyAllowance(location.name, displayItemName(price)) !== 0)
                .map(price => ({ price, best: bestOtherSale(price) }))
                .filter(entry => entry.best && Number.isFinite(Number(entry.best.sellPrice)))
                .filter(entry => {
                    const quantity = getBuyQuantity(location.name, displayItemName(entry.price), entry.price.buyPrice);
                    return quantity !== 0 || getCargoCapacity()?.free === 0;
                });
            const profitable = candidates.filter(entry => Number(entry.best.sellPrice) > Number(entry.price.buyPrice));
            const losses = candidates.filter(entry => Number(entry.best.sellPrice) < Number(entry.price.buyPrice));
            const selected = profitable.length ? profitable : (showUnprofitable ? losses : []);
            if (!selected.length) continue;
            selected.sort((a, b) => {
                const marginA = Number(a.best.sellPrice) - Number(a.price.buyPrice);
                const marginB = Number(b.best.sellPrice) - Number(b.price.buyPrice);
                return profitable.length
                    ? marginB - marginA || displayItemName(a.price).localeCompare(displayItemName(b.price))
                    : marginB - marginA || displayItemName(a.price).localeCompare(displayItemName(b.price));
            });
            opportunitiesByLocation.push({ ...location, opportunities: selected, isUnprofitable: profitable.length === 0 });
        }
        opportunitiesByLocation.sort((a, b) => a.name.localeCompare(b.name));

        if (!opportunitiesByLocation.length) {
            const empty = document.createElement('div');
            empty.className = 'st-no-route';
            empty.textContent = latestPrices.length
                ? 'No profitable flips found from the latest recorded scans. Refresh prices or wait for more locations to be scanned.'
                : 'No shared location prices have been recorded yet.';
            container.appendChild(empty);
            container.dataset.priceSignature = signature;
            return;
        }

        const intro = document.createElement('div');
        intro.className = 'st-no-route';
        intro.style.padding = '2px 2px 8px';
        intro.textContent = `${opportunitiesByLocation.length} buying location(s) · Based on the latest scan for each location`;
        container.appendChild(intro);

        if (hasPlayerAccess) {
            const playerInfo = document.createElement('div');
            playerInfo.className = 'st-no-route';
            playerInfo.style.padding = '0 2px 8px';
            playerInfo.textContent = 'Player count includes players arriving since last price update.';
            container.appendChild(playerInfo);
        }

        opportunitiesByLocation.forEach(location => {
            const group = document.createElement('section');
            group.className = 'st-location-group';
            const expanded = expandedLocations.has(location.id);
            group.dataset.locationId = location.id;
            group.dataset.locationName = location.name;
            group.dataset.itemCount = String(location.opportunities.length);
            group.dataset.expanded = String(expanded);

            const counts = playerCounts.find(item => playerDestinationId(item.destination) === location.id) || {};

            // Always show the single strongest cargo-adjusted opportunity for
            // this buying location, even while the location group is collapsed.
            const rankedBest = [...location.opportunities].map(entry => {
                const quantity = getBuyQuantity(location.name, displayItemName(entry.price), entry.price.buyPrice);
                const perItem = Number(entry.best.sellPrice) - Number(entry.price.buyPrice);
                const cargoState = getCargoCapacity();
                const cargoFull = !!cargoState && !cargoState.manual && cargoState.free === 0;
                const estimatedProfit = quantity !== null && quantity > 0
                    ? quantity * perItem
                    : (cargoFull ? perItem : 0);
                return { ...entry, quantity, perItem, estimatedProfit, cargoFull };
            }).sort((a, b) => b.estimatedProfit - a.estimatedProfit || b.perItem - a.perItem)[0];

            if (rankedBest) {
                const bestSummary = document.createElement('div');
                bestSummary.className = 'st-location-updated';
                bestSummary.style.padding = '5px 9px 7px';
                bestSummary.style.fontWeight = '600';
                const isLoss = Number(rankedBest.perItem) < 0;
                bestSummary.style.color = isLoss ? '#ff7b72' : '#7ee787';
                const amount = isLoss ? -rankedBest.perItem : rankedBest.perItem;
                const totalAmount = isLoss ? -rankedBest.estimatedProfit : rankedBest.estimatedProfit;
                const automaticCargoEnabled = GM_getValue('flock_include_potential_cargo_profit', true) !== false;
                const cargoCapacity = getCargoCapacity();
                const profitText = !cargoCapacity
                    ? automaticCargoEnabled
                        ? `${isLoss ? '−' : '+'}${formatPrice(amount)} / item · automatic cargo detection unavailable`
                        : `${isLoss ? '−' : '+'}${formatPrice(amount)} / item · enter max cargo in Settings`
                    : rankedBest.cargoFull
                        ? `${isLoss ? '−' : '+'}${formatPrice(amount)} / item · cargo full`
                        : `${isLoss ? '−' : '+'}${formatPrice(totalAmount)} potential cargo ${isLoss ? 'loss' : 'profit'}`;
                bestSummary.textContent = `${isLoss ? 'Best loss' : 'Best profit'}: ${displayItemName(rankedBest.price)} → ${rankedBest.best.destinationName || rankedBest.best.destination} · ${profitText}`;
                group.appendChild(bestSummary);
            }

            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'st-location-toggle';
            toggle.setAttribute('aria-expanded', String(expanded));
            const updateToggle = () => {
                toggle.textContent = `${group.dataset.expanded === 'true' ? '▾' : '▸'} ${location.name} · ${location.opportunities.length} flip(s)` +
                    (hasPlayerAccess ? ` · ${Number(counts.arrivals || 0)} players` : '');
            };
            updateToggle();

            const content = document.createElement('div');
            content.className = 'st-location-content';
            content.hidden = !expanded;
            toggle.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                const next = group.dataset.expanded !== 'true';
                group.dataset.expanded = String(next);
                toggle.setAttribute('aria-expanded', String(next));
                content.hidden = !next;
                updateToggle();
            });
            group.append(toggle, content);

            location.opportunities.forEach(({ price, best }) => {
                const row = document.createElement('div');
                row.className = 'st-location-price-row';
                row.style.display = 'block';

                const item = document.createElement('div');
                item.className = 'st-location-item';
                item.style.fontWeight = 'bold';
                item.textContent = displayItemName(price);
                row.appendChild(item);

                const buyLine = document.createElement('div');
                buyLine.className = 'st-location-values';
                buyLine.style.textAlign = 'left';
                buyLine.textContent = `Buy here: ${formatPrice(price.buyPrice)}`;
                row.appendChild(buyLine);

                const quantity = getBuyQuantity(location.name, displayItemName(price), price.buyPrice);
                if (quantity !== null) {
                    const totalCost = quantity * Number(price.buyPrice);
                    const totalProfit = quantity * (Number(best.sellPrice) - Number(price.buyPrice));
                    const calc = document.createElement('div');
                    calc.className = 'st-location-updated';
                    const perItem = Number(best.sellPrice) - Number(price.buyPrice);
                    const isLoss = perItem < 0;
                    calc.textContent = quantity === 0 && !!getCargoCapacity() && !getCargoCapacity().manual && getCargoCapacity().free === 0
                        ? `Cargo full · 0 free · Potential ${isLoss ? 'loss' : 'profit'} ${isLoss ? '−' : '+'}${formatPrice(Math.abs(perItem))} / item`
                        : `Can buy ${quantity} · Cost ${formatPrice(totalCost)} · Potential ${isLoss ? 'loss' : 'profit'} ${isLoss ? '−' : '+'}${formatPrice(Math.abs(totalProfit))}`;
                    row.appendChild(calc);
                }

                const sellLine = document.createElement('div');
                sellLine.className = 'st-location-updated';
                const perItemProfit = Number(best.sellPrice) - Number(price.buyPrice);
                const isLoss = perItemProfit < 0;
                sellLine.textContent = `Best sell: ${best.destinationName || best.destination} · ${formatPrice(best.sellPrice)} · ${isLoss ? '−' : '+'}${formatPrice(Math.abs(perItemProfit))} / item`;
                sellLine.style.color = isLoss ? '#ff7b72' : '#7ee787';
                row.appendChild(sellLine);

                const updated = document.createElement('span');
                updated.className = 'st-location-updated';
                updated.textContent = `Buy scan: ${formatObservedAt(price)} · Sell scan: ${formatObservedAt(best)}`;
                row.appendChild(updated);
                content.appendChild(row);
            });

            container.appendChild(group);
        });

        container.dataset.priceSignature = signature;
        container.scrollTop = previousScrollTop;
    }

    // --------------------------------------------------
    // ACTUAL REALISED TRAVEL PROFIT
    // --------------------------------------------------

    function hashSaleKey(value) {
        let hash = 2166136261;
        for (let i = 0; i < value.length; i++) {
            hash ^= value.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        return (hash >>> 0).toString(16).padStart(8, '0');
    }

    function parseRelativeSaleTime(value) {
        const now = Date.now();
        const text = clean(value).toLowerCase();
        let match = text.match(/(\d+)\s*(m|min|mins|minute|minutes)\s*ago/);
        if (match) return new Date(now - Number(match[1]) * 60000).toISOString();
        match = text.match(/(\d+)\s*(h|hr|hrs|hour|hours)\s*ago/);
        if (match) return new Date(now - Number(match[1]) * 3600000).toISOString();
        match = text.match(/(\d+)\s*(d|day|days)\s*ago/);
        if (match) return new Date(now - Number(match[1]) * 86400000).toISOString();
        if (/just now|a moment ago/.test(text)) return new Date(now).toISOString();
        if (/yesterday/.test(text)) return new Date(now - 86400000).toISOString();
        return new Date(now).toISOString();
    }

    function collectTradeLogSales() {
        const lines = (document.body?.innerText || '').split(/\n+/)
            .map(line => clean(line)).filter(Boolean);
        const sales = [];
        const transactionStart = /^(?:Sold|Bought)\s+\d+\s*[×x]\s+/i;

        for (let i = 0; i < lines.length; i++) {
            const sold = lines[i].match(/^Sold\s+(\d+)\s*[×x]\s*(.+?)\s+in\s+(.+)$/i);
            if (!sold) continue;
            const block = [];
            for (let j = i + 1; j < lines.length && j <= i + 7; j++) {
                if (transactionStart.test(lines[j])) break;
                block.push(lines[j]);
            }
            const proceedsLine = block.find(line => /^\+\s*£\s*[\d,]+(?:\.\d+)?$/.test(line));
            const profitLine = block.find(line => /^profit\s+-?£\s*[\d,]+(?:\.\d+)?$/i.test(line));
            const timeLabel = block.find(line =>
                /(?:\d+\s*(?:m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\s*ago|just now|a moment ago|yesterday)/i.test(line)
            );
            if (!proceedsLine || !profitLine || !timeLabel) continue;
            const proceeds = Number(proceedsLine.replace(/[^\d.]/g, ''));
            const profitMatch = profitLine.match(/^profit\s+(-)?£\s*([\d,]+(?:\.\d+)?)$/i);
            const profit = profitMatch
                ? Number(profitMatch[2].replace(/,/g, '')) * (profitMatch[1] ? -1 : 1)
                : NaN;
            if (!Number.isFinite(proceeds) || !Number.isFinite(profit)) continue;
            sales.push({
                itemName: clean(sold[2]),
                destination: clean(sold[3]),
                quantity: Number(sold[1]),
                proceeds: Math.round(proceeds),
                profit: Math.round(profit),
                approximateTime: parseRelativeSaleTime(timeLabel)
            });
        }
        return sales;
    }

    // Customs seizures are recorded in the visible Trade Log, not in the
    // STATURE money API. Treat the displayed loss as a realised trading loss.
    function collectTradeLogLosses() {
        const lines = (document.body?.innerText || '').split(/\n+/)
            .map(line => clean(line)).filter(Boolean);
        const losses = [];
        const eventStart = /^(?:Sold|Bought|Customs seized|Bandits stole|Robbers took)\s+/i;
        const lossPatterns = [
            { regex: /^Customs seized\s+(\d+)\s*[×x]\s*(.+)$/i, eventType: 'customs_seizure' },
            { regex: /^(?:Robbers took|Bandits stole)\s+(\d+)\s*[×x]\s*(.+)$/i, eventType: 'robber_theft' }
        ];

        for (let i = 0; i < lines.length; i++) {
            const matched = lossPatterns.map(pattern => ({ ...pattern, match: lines[i].match(pattern.regex) })).find(entry => entry.match);
            if (!matched) continue;
            const seized = matched.match;

            const block = [];
            for (let j = i + 1; j < lines.length && j <= i + 7; j++) {
                if (eventStart.test(lines[j])) break;
                block.push(lines[j]);
            }
            const lossLine = block.find(line => /^lost\s+£\s*[\d,]+(?:\.\d+)?$/i.test(line));
            const timeLabel = block.find(line =>
                /(?:\d+\s*(?:m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\s*ago|just now|a moment ago|yesterday)/i.test(line)
            );
            if (!lossLine || !timeLabel) continue;

            const loss = Math.round(Number(lossLine.replace(/[^\d.]/g, '')));
            const quantity = Number(seized[1]);
            if (!Number.isFinite(loss) || loss <= 0 || !Number.isInteger(quantity) || quantity <= 0) continue;

            const eventAt = parseRelativeSaleTime(timeLabel);
            // Relative Trade Log labels are minute-granular. Rounding the
            // reconstructed event time to a minute gives a stable dedupe key
            // when the page is refreshed and the label counts down.
            const eventMinute = Math.floor(new Date(eventAt).getTime() / 60000);
            const itemName = clean(seized[2]);
            const sourceKey = hashSaleKey([
                matched.eventType + '_v1', eventMinute, normaliseItemName(itemName), quantity, loss
            ].join('|'));
            losses.push({
                sourceKey, eventTime: Math.floor(new Date(eventAt).getTime() / 1000),
                eventAt, eventType: matched.eventType, itemName, quantity, loss
            });
        }
        return losses;
    }

    // --------------------------------------------------
    // DAILY PURCHASE ALLOWANCES
    // --------------------------------------------------


    function purchaseAllowanceKey(day, destination, itemName) {
        return [day, slug(destination), normaliseItemName(itemName)].join('|');
    }

    function parseDisplayedDailyAllowance(text) {
        const value = clean(text);
        const match = value.match(/\b(\d[\d,]*)\s+left\s+to\s+buy\s+today\b/i);
        return match ? Math.max(0, Number(match[1].replace(/,/g, ''))) : null;
    }

    function getAllowanceSnapshot() {
        const value = GM_getValue(playerScopedKey(ALLOWANCE_SNAPSHOT_KEY), {});
        return value && typeof value === 'object' ? value : {};
    }

    function storeDisplayedAllowance(destination, itemName, remaining, purchaseMax = null) {
        if (!Number.isFinite(remaining) && !Number.isFinite(purchaseMax)) return;
        const today = new Date().toISOString().slice(0, 10);
        const snapshot = getAllowanceSnapshot();
        const key = purchaseAllowanceKey(today, destination, itemName);
        snapshot[key] = {
            day: today, destination, itemName,
            remaining: Number.isFinite(remaining) ? Math.max(0, remaining) : null,
            purchaseMax: Number.isFinite(purchaseMax) ? Math.max(0, purchaseMax) : null,
            updatedAt: Date.now()
        };
        const cutoff = Date.now() - 3 * 86400000;
        Object.keys(snapshot).forEach(k => { if (!snapshot[k] || Number(snapshot[k].updatedAt || 0) < cutoff) delete snapshot[k]; });
        GM_setValue(playerScopedKey(ALLOWANCE_SNAPSHOT_KEY), snapshot);
    }

    function getRemainingDailyAllowance(destination, itemName) {
        const today = new Date().toISOString().slice(0, 10);
        const key = purchaseAllowanceKey(today, destination, itemName);
        const snapshot = getAllowanceSnapshot();
        const observed = snapshot[key];
        // STATURE markets allow up to 100 purchases per item per day.
        // If this browser has not observed today's allowance yet, assume the
        // full 100/100 remains rather than treating it as unlimited.
        return observed && observed.remaining != null && Number.isFinite(Number(observed.remaining))
            ? Math.max(0, Number(observed.remaining))
            : 100;
    }

    function getCargoCapacity() {
        const useAutomaticCargo = GM_getValue('flock_include_potential_cargo_profit', true) !== false;
        if (!useAutomaticCargo) {
            const manualMaximum = Number(GM_getValue('flock_manual_max_cargo', ''));
            if (!Number.isFinite(manualMaximum) || manualMaximum <= 0) return null;
            // Manual mode treats the entered maximum as the available cargo
            // allowance for a planned trip; current hold usage is not inferred.
            return { used: 0, total: Math.floor(manualMaximum), free: Math.floor(manualMaximum), manual: true };
        }

        const text = document.body?.innerText || '';
        const patterns = [
            /(?:cargo|hold)\s*[:\-]?\s*(\d[\d,]*)\s*\/\s*(\d[\d,]*)/i,
            /(\d[\d,]*)\s*\/\s*(\d[\d,]*)\s*(?:cargo|hold)/i
        ];
        for (const pattern of patterns) {
            const match = text.match(pattern);
            if (match) {
                const used = Number(match[1].replace(/,/g, ''));
                const total = Number(match[2].replace(/,/g, ''));
                if (Number.isFinite(used) && Number.isFinite(total) && total >= used) return { used, total, free: total - used, manual: false };
            }
        }
        return null;
    }

    function getBuyQuantity(destination, itemName, buyPrice, stock = Infinity) {
        const cargo = getCargoCapacity();
        const allowance = getRemainingDailyAllowance(destination, itemName);
        const snapshot = getAllowanceSnapshot()[purchaseAllowanceKey(new Date().toISOString().slice(0, 10), destination, itemName)];
        const orderMaximum = snapshot?.purchaseMax == null ? 100 : Number(snapshot.purchaseMax);
        if (!cargo || !Number.isFinite(Number(buyPrice)) || Number(buyPrice) <= 0) return null;
        // Unknown daily allowance/order maximum defaults to STATURE's 100/100.
        // A known zero allowance or zero order maximum still makes the item unbuyable.
        const allowanceLimit = allowance;
        return Math.max(0, Math.min(
            cargo.free,
            allowanceLimit,
            Number.isFinite(orderMaximum) ? orderMaximum : Infinity,
            Number.isFinite(stock) ? stock : Infinity
        ));
    }

    async function collectApiTravelSales() {
        const apiKey = GM_getValue('flock_stature_api_key', null);
        if (!apiKey) return [];
        const result = await statureRequest('user', 'money', apiKey);
        const recent = result?.data?.money?.recent;
        if (!Array.isArray(recent)) {
            throw new Error('STATURE money response did not contain money.recent.');
        }

        const tradeLogSales = collectTradeLogSales();
        const candidates = recent
            .filter(tx => tx && tx.reason === 'travel_sell' &&
                Number.isFinite(Number(tx.time)) &&
                Number.isFinite(Number(tx.amount)) && Number(tx.amount) > 0)
            .map(tx => ({
                transactionTime: Number(tx.time),
                proceeds: Math.round(Number(tx.amount)),
                walletAfter: Number(tx.wallet_after),
                sourceKey: hashSaleKey([
                    'travel_sell_v1', Number(tx.time), Number(tx.amount),
                    Number(tx.wallet_after)
                ].join('|'))
            }))
            .sort((a, b) => b.transactionTime - a.transactionTime);

        const matched = [];
        const usedTransactions = new Set();
        for (const logSale of tradeLogSales) {
            let best = null;
            let bestDelta = Infinity;
            for (const tx of candidates) {
                if (usedTransactions.has(tx.sourceKey) || tx.proceeds !== logSale.proceeds) continue;
                const delta = Math.abs(tx.transactionTime * 1000 - new Date(logSale.approximateTime).getTime());
                // Relative labels are approximate; use them only to match the
                // visible Trade log row to an exact money API transaction.
                if (delta <= 10 * 60 * 1000 && delta < bestDelta) {
                    best = tx;
                    bestDelta = delta;
                }
            }
            if (!best) continue;
            usedTransactions.add(best.sourceKey);
            matched.push({
                sourceKey: best.sourceKey,
                transactionTime: best.transactionTime,
                soldAt: new Date(best.transactionTime * 1000).toISOString(),
                itemName: logSale.itemName,
                destination: logSale.destination,
                quantity: logSale.quantity,
                proceeds: logSale.proceeds,
                profit: logSale.profit
            });
        }
        return matched;
    }

    let travelSalesSyncInProgress = false;
    let travelProfitRefreshInProgress = false;

    async function syncCompletedSales() {
        if (travelSalesSyncInProgress || !GM_getValue('flock_stature_api_key', null)) return;
        travelSalesSyncInProgress = true;
        try {
            let changed = false;
            const losses = collectTradeLogLosses();
            if (losses.length) {
                await priceRequest('POST', '/api/travel-losses', { losses });
                changed = true;
                await refreshTravelProfit();
            }
            const sales = await collectApiTravelSales();
            if (sales.length) {
                await priceRequest('POST', '/api/travel-sales', { sales });
                changed = true;
            }
            if (changed) await refreshTravelProfit();
        } catch (error) {
            console.warn('[Flock Tracker] Could not sync completed sales:', error.message || error);
        } finally {
            travelSalesSyncInProgress = false;
        }
    }

    async function refreshTravelProfit() {
        const container = document.getElementById('stature-travel-profit-section');
        if (!container || travelProfitRefreshInProgress || !GM_getValue('flock_stature_api_key', null)) return;
        travelProfitRefreshInProgress = true;
        try {
            const result = await priceRequest('GET', '/api/travel-profit');
            container.innerHTML = '';
            const summary = document.createElement('div');
            summary.className = 'st-opportunity';
            const realised = document.createElement('div');
            realised.className = 'st-opportunity-name';
            realised.textContent = 'Realised Profit · 3 days';
            const realisedValue = document.createElement('div');
            realisedValue.className = Number(result.totalProfit) >= 0 ? 'st-profit' : 'st-loss';
            realisedValue.style.fontSize = '22px';
            realisedValue.textContent = `${Number(result.totalProfit) >= 0 ? '+' : ''}${formatPrice(Number(result.totalProfit) || 0)}`;
            const pending = document.createElement('div');
            pending.className = 'st-opportunity-detail';
            pending.textContent = `Profit pending: ${formatPrice(Number(result.pendingProceeds) || 0)} · ${Number(result.pendingSales) || 0} unmatched sale(s)`;
            summary.append(realised, realisedValue, pending);
            if (Number(result.totalLosses) > 0) {
                const losses = document.createElement('div');
                losses.className = 'st-opportunity-detail';
                losses.textContent = `Cargo losses (customs / robberies): −${formatPrice(Number(result.totalLosses) || 0)} · ${Number(result.lossEvents) || 0} event(s)`;
                losses.style.color = '#ff7b72';
                summary.appendChild(losses);
            }
            container.appendChild(summary);
            const heading = document.createElement('div');
            heading.className = 'st-section';
            heading.textContent = 'Daily realised profit · UTC';
            container.appendChild(heading);
            const days = Array.isArray(result.days) ? result.days.slice(-3) : [];
            days.forEach(day => {
                const row = document.createElement('div');
                row.className = 'st-opportunity';
                const label = document.createElement('div');
                label.className = 'st-opportunity-name';
                const date = new Date(`${day.date}T00:00:00Z`);
                label.textContent = Number.isNaN(date.getTime()) ? String(day.date || '') : `${String(date.getUTCDate()).padStart(2,'0')}/${String(date.getUTCMonth()+1).padStart(2,'0')}/${date.getUTCFullYear()}`;
                const amount = document.createElement('div');
                amount.className = Number(day.profit) >= 0 ? 'st-profit' : 'st-loss';
                amount.textContent = `${Number(day.profit) >= 0 ? '+' : ''}${formatPrice(Number(day.profit) || 0)}`;
                row.append(label, amount);
                container.appendChild(row);
            });
        } catch (error) {
            console.warn('[Flock Tracker] Could not load realised travel profit:', error.message || error);
        } finally {
            travelProfitRefreshInProgress = false;
        }
    }

    // CURRENT LOCATION TRADING OPPORTUNITIES
    // --------------------------------------------------

    function renderPrices() {
        const container = document.getElementById('stature-shared-prices');
        const count = document.getElementById('stature-price-count');
        const locationLabel = document.getElementById('stature-current-location');
        if (!container || !count) return;

        renderSearchResults();
        renderLocations();
        currentLocation = getCurrentOrLastDestination() || currentLocation;
        if (locationLabel) locationLabel.textContent = currentLocation ? `CURRENT LOCATION: ${currentLocation.name}` : 'Current location could not be detected';
        if (!currentLocation) {
            count.textContent = 'Waiting for current location';
            container.textContent = 'Open a destination market page to see available trading opportunities.';
            return;
        }

        const livePrices = collectPrices();
        const localPrices = livePrices.length ? livePrices : sharedPrices.filter(price => playerDestinationId(price.destinationName || price.destination) === currentLocation.id);
        currentLocationPrices = localPrices;
        const buyable = localPrices.filter(price =>
            price.category !== 'speciality_shop' &&
            price.buyPrice != null &&
            Number.isFinite(Number(price.buyPrice)) &&
            Number(price.buyPrice) > 0 &&
            getRemainingDailyAllowance(currentLocation.name, displayItemName(price)) !== 0 &&
            (getBuyQuantity(currentLocation.name, displayItemName(price), price.buyPrice) > 0 || getCargoCapacity()?.free === 0)
        );
        const opportunities = buyable.map(item => {
            const itemKey = normaliseItemName(displayItemName(item));
            const candidates = sharedPrices.filter(candidate =>
                candidate.category !== 'speciality_shop' &&
                normaliseItemName(displayItemName(candidate)) === itemKey &&
                playerDestinationId(candidate.destinationName || candidate.destination) !== currentLocation.id &&
                candidate.sellPrice != null &&
                Number.isFinite(Number(candidate.sellPrice))
            ).sort((a, b) => Number(b.sellPrice) - Number(a.sellPrice));
            const best = candidates.find(candidate => Number(candidate.sellPrice) > Number(item.buyPrice));
            if (!best) return null;
            const quantity = getBuyQuantity(currentLocation.name, displayItemName(item), item.buyPrice);
            const cargoState = getCargoCapacity();
                const cargoFull = !!cargoState && !cargoState.manual && cargoState.free === 0;
            if (quantity === null || (quantity <= 0 && !cargoFull)) return null;
            const totalCost = quantity * Number(item.buyPrice);
            const potentialProfit = quantity * (Number(best.sellPrice) - Number(item.buyPrice));
            return { item, best, quantity, totalCost, potentialProfit };
        }).filter(Boolean).sort((a, b) => b.potentialProfit - a.potentialProfit);

        count.textContent = `${opportunities.length} profitable item(s)`;
        container.innerHTML = '';

        const cargo = getCargoCapacity();
        if (cargo) {
            const cargoLine = document.createElement('div');
            cargoLine.className = 'st-no-route';
            cargoLine.textContent = cargo.manual ? `Max cargo (manual): ${cargo.total}` : `Cargo: ${cargo.used}/${cargo.total} · ${cargo.free} free`;
            container.appendChild(cargoLine);
        }

        const heading = document.createElement('div');
        heading.className = 'st-section';
        heading.textContent = 'Current location';
        container.appendChild(heading);

        if (!opportunities.length) {
            const empty = document.createElement('div');
            empty.className = 'st-no-route';
            empty.textContent = 'No purchasable items with a profitable selling destination are available here.';
            container.appendChild(empty);
            return;
        }

        opportunities.forEach(({ item, best, quantity, totalCost, potentialProfit }) => {
            const card = document.createElement('div');
            card.className = 'st-opportunity';

            const name = document.createElement('div');
            name.className = 'st-opportunity-name';
            name.textContent = displayItemName(item);

            const cost = document.createElement('div');
            cost.className = 'st-opportunity-detail';
            cost.textContent = quantity === 0 && !!getCargoCapacity() && !getCargoCapacity().manual && getCargoCapacity().free === 0
                ? 'Cargo full · 0 free · Buy cost will be calculated when space is available'
                : `Buy cost to fill cargo (${quantity}): ${formatPrice(totalCost)}`;

            const sell = document.createElement('div');
            sell.className = 'st-opportunity-detail';
            sell.textContent = `Sell at ${best.destinationName || best.destination}`;

            const profit = document.createElement('div');
            profit.className = potentialProfit >= 0 ? 'st-profit' : 'st-loss';
            profit.style.fontSize = '12px';
            profit.textContent = quantity === 0 && !!getCargoCapacity() && !getCargoCapacity().manual && getCargoCapacity().free === 0
                ? `Potential profit per item: +${formatPrice(Number(best.sellPrice) - Number(item.buyPrice))}`
                : `Potential profit: ${potentialProfit >= 0 ? '+' : ''}${formatPrice(potentialProfit)}`;

            const updated = document.createElement('div');
            updated.className = 'st-search-time';
            updated.textContent = `Price last updated ${formatObservedAt(best).toLowerCase()}`;

            card.append(name, cost, sell, profit, updated);
            container.appendChild(card);
        });
    }

    // --------------------------------------------------
    // VERSION / UPDATE ENFORCEMENT
    // --------------------------------------------------

    function compareVersions(a, b) {
        const left = String(a || '0').split('.').map(v => parseInt(v, 10) || 0);
        const right = String(b || '0').split('.').map(v => parseInt(v, 10) || 0);
        for (let i = 0; i < Math.max(left.length, right.length); i++) {
            const x = left[i] || 0;
            const y = right[i] || 0;
            if (x !== y) return x < y ? -1 : 1;
        }
        return 0;
    }

    function showUpdateRequired(minimumVersion, latestVersion) {
        const notice = document.createElement('div');
        notice.id = 'flock-update-required';
        notice.style.cssText = [
            'position:fixed', 'z-index:2147483647', 'top:12px', 'left:50%',
            'transform:translateX(-50%)', 'width:min(360px,calc(100vw - 24px))',
            'box-sizing:border-box', 'padding:14px', 'border:1px solid #d97706',
            'border-radius:12px', 'background:#181818', 'color:#fff',
            'box-shadow:0 8px 30px rgba(0,0,0,.4)',
            'font:13px/1.45 Arial,sans-serif'
        ].join(';');

        const title = document.createElement('div');
        title.textContent = 'Price Tracker update required';
        title.style.cssText = 'font-weight:700;font-size:15px;margin-bottom:6px';
        const detail = document.createElement('div');
        detail.textContent = `Your version (${SCRIPT_VERSION}) is no longer supported. Install version ${latestVersion || minimumVersion} or newer to continue using shared prices.`;
        detail.style.cssText = 'color:#ddd;margin-bottom:12px';
        const link = document.createElement('a');
        link.href = UPDATE_URL;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Open latest update';
        link.style.cssText = 'display:block;text-align:center;padding:9px 12px;border-radius:8px;background:#d97706;color:#111;font-weight:700;text-decoration:none';
        notice.append(title, detail, link);
        document.body.appendChild(notice);
    }

    async function checkMinimumVersion() {
        try {
            const result = await request('GET', '/api/version');
            const minimum = String(result.minimumVersion || '0');
            const latest = String(result.latestVersion || minimum);
            if (compareVersions(SCRIPT_VERSION, minimum) < 0) {
                showUpdateRequired(minimum, latest);
                return false;
            }
        } catch (error) {
            // Older backend deployments do not expose /api/version yet.
            // Continue startup; once the enforcement backend is deployed,
            // all subsequent API calls carry X-Flock-Version.
            console.warn('[Flock Tracker] Version check unavailable:', error.message);
        }
        return true;
    }

    // --------------------------------------------------
    // START TRACKER
    // --------------------------------------------------

    function start() {
        createPanel();
        updatePlayerRegistrationDisplay();

        if (GM_getValue('flock_stature_api_key', null)) {
            ensurePriceAccess().then(() => {
                playerActivityMessage('STATURE API key verified. Shared Price Tracker access is active.', 'success');
            }).catch(error => {
                playerActivityMessage(error.message || 'Price Tracker access verification failed.', 'error');
                setStatus(error.message || 'Price Tracker access verification failed.', 'error');
            });
        } else {
            playerActivityMessage('Register a STATURE API key to unlock the Price Tracker.', 'normal');
            setStatus('Register a STATURE API key in Settings to use shared prices.', 'error');
        }

        // One scan when the travel page is opened; no repeated background scans.
        scanAndUpload(false);
        refreshPrices();
        updatePlayerRegistrationDisplay();
        refreshPlayerCounts();
        reportPlayerStatus();
        syncCompletedSales();
        refreshTravelProfit();

        setInterval(() => refreshPrices(false), REFRESH_INTERVAL);
        setInterval(() => { syncCompletedSales(); refreshTravelProfit(); }, REFRESH_INTERVAL);
        setInterval(() => {
            reportPlayerStatus();
            refreshPlayerCounts();
        }, PLAYER_REPORT_INTERVAL);

        updateLastScanDisplay();
        console.log(`[Flock Tracker] Version ${SCRIPT_VERSION} started.`);
    }

    checkMinimumVersion().then(allowed => {
        if (!allowed) return;
        startFlockHospitalMonitoring();
        if (/\/travel\.php$/i.test(window.location.pathname)) start();
    });

})();
