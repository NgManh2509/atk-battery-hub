const HID = require('node-hid');

const COMPX_VENDOR_IDS = new Set([0x3554]);
const BEKEN_VENDOR_IDS = new Set([0x1d57]);
const EXCLUDED_PRODUCT_IDS = new Set([0xfa09]); // Receiver bàn phím (AULA/MCHOSE)

const USAGE_PAGE_COMPX = 0xff02;
const USAGE_PAGE_BEKEN = 0x000a;

// Giao thức CompX (17 bytes): [ReportID (0x08), SubCommand, ...14x 0x00, Checksum]
const STATUS_REQUEST = [0x08, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x4a];
const BATTERY_REQUEST = [0x08, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x49];

const FRAME_LENGTH = 17;
const RESPONSE_TIMEOUT_MS = 4000;
const REPOKE_MS = 500;
const READ_SLICE_MS = 100;
const OFF_ANSWERS = 2;
const MAX_QUEUED_FRAMES = 64;

const sessions = new Map();

function acquire(path) {
    let opening = sessions.get(path);
    if (!opening) {
        opening = HID.HIDAsync.open(path);
        sessions.set(path, opening);
        opening.catch(() => {
            if (sessions.get(path) === opening) sessions.delete(path);
        });
    }
    return opening;
}

function dropSession(path, dev) {
    sessions.delete(path);
    if (dev) dev.close().catch(() => { });
}

async function readFrame(path, dev, timeoutMs) {
    try {
        return Array.from(await dev.read(timeoutMs));
    } catch (e) {
        dropSession(path, dev);
        throw e;
    }
}

async function writeFrame(path, dev, bytes) {
    try {
        await dev.write(bytes);
    } catch (e) {
        dropSession(path, dev);
        throw e;
    }
}

async function flushQueuedFrames(path, dev) {
    for (let i = 0; i < MAX_QUEUED_FRAMES; i++) {
        const frame = await readFrame(path, dev, 0);
        if (frame.length === 0) break;
    }
}

function parseBatteryFrame(arr) {
    if (arr.length < 10 || arr[0] !== 0x08 || arr[1] !== 0x04) return null;
    const capacity = arr[6];
    if (!(capacity > 0 && capacity <= 100)) return null;

    return {
        capacity,
        charging: Boolean(arr[7]),
        voltageMv: (arr[8] << 8) | arr[9],
    };
}

// Giao thức Beken / Xenta (1D57:FA60): 5 bytes [0x03, MM, 0x40|0x41|0x43, ST, LL]
function parseBekenFrame(arr) {
    if (arr.length < 5 || arr[0] !== 0x03) return null;
    const model = arr[1];
    const flag = arr[2];
    if (flag !== 0x40 && flag !== 0x41 && flag !== 0x43) return null;

    const status = arr[3];
    const rawLevel = arr[4];
    const capacity = model === 0x10 && rawLevel <= 10 ? rawLevel * 10 : rawLevel;
    if (!(capacity > 0 && capacity <= 100)) return null;

    return {
        capacity,
        charging: status === 0x02 || status === 0x03,
        voltageMv: null,
    };
}

function parseStatusFrame(arr) {
    if (arr.length < FRAME_LENGTH || arr[0] !== 0x08 || arr[1] !== 0x03 || arr[6] > 1) {
        return null;
    }
    let sum = 0;
    for (let i = 0; i < FRAME_LENGTH - 1; i++) sum += arr[i];
    if (((0x55 - sum) & 0xff) !== arr[FRAME_LENGTH - 1]) return null;

    return arr[6] === 1;
}

const USB_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedMice = null;
let cachedAt = 0;

async function findAtkMice(forceRefresh = false) {
    if (!forceRefresh && cachedMice && (Date.now() - cachedAt) < USB_CACHE_TTL_MS) {
        return cachedMice;
    }

    const rawDevices = await HID.devicesAsync();
    const groups = new Map();

    for (const info of rawDevices) {
        const isCompx = COMPX_VENDOR_IDS.has(info.vendorId);
        const isBeken = BEKEN_VENDOR_IDS.has(info.vendorId);
        if (!isCompx && !isBeken) continue;
        if (EXCLUDED_PRODUCT_IDS.has(info.productId)) continue;

        const rawProduct = (info.product || '').replace(/_/g, ' ').trim();
        const productName = !rawProduct || /^2\.4g wireless device$/i.test(rawProduct)
            ? 'Attack Shark R1'
            : rawProduct;

        const key = `${info.vendorId}:${info.productId}:${info.serialNumber || ''}`;
        if (!groups.has(key)) {
            groups.set(key, {
                id: key,
                protocol: isBeken ? 'beken' : 'compx',
                vendorId: info.vendorId,
                productId: info.productId,
                product: productName,
                manufacturer: info.manufacturer || 'Attack Shark',
                channels: [],
            });
        }
        groups.get(key).channels.push({
            path: info.path,
            usagePage: info.usagePage,
            usage: info.usage,
            interface: info.interface,
        });
    }

    cachedMice = Array.from(groups.values()).filter((d) =>
        d.protocol === 'beken'
            ? d.channels.some((c) => c.usagePage === USAGE_PAGE_BEKEN)
            : d.channels.some((c) => c.usagePage === USAGE_PAGE_COMPX)
    );
    cachedAt = Date.now();
    return cachedMice;
}

function invalidateCache() {
    cachedMice = null;
}

function getCommandChannels(logicalDevice) {
    if (logicalDevice.protocol === 'beken') {
        return logicalDevice.channels.filter((c) => c.usagePage === USAGE_PAGE_BEKEN);
    }
    const main = logicalDevice.channels.find((c) => c.usagePage === USAGE_PAGE_COMPX);
    const others = logicalDevice.channels.filter((c) => c !== main && c.usagePage >= 0xff00);
    return main ? [main, ...others] : [];
}

async function readFromBekenChannel(channel) {
    const dev = await acquire(channel.path);
    await flushQueuedFrames(channel.path, dev);

    const deadline = Date.now() + RESPONSE_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const remaining = Math.max(READ_SLICE_MS, deadline - Date.now());
        const frame = await readFrame(channel.path, dev, Math.min(500, remaining));
        if (frame.length === 0) continue;

        const reading = parseBekenFrame(frame);
        if (reading) return reading;
    }

    throw new Error('mouse is off');
}

async function readFromCompxChannel(channel) {
    const dev = await acquire(channel.path);
    await flushQueuedFrames(channel.path, dev);

    const deadline = Date.now() + RESPONSE_TIMEOUT_MS;
    let nextPoke = 0;
    let pokes = 0;
    let connected = null;
    let offInARow = 0;

    while (Date.now() < deadline) {
        if (Date.now() >= nextPoke) {
            await writeFrame(channel.path, dev, STATUS_REQUEST);
            if (connected || (connected === null && pokes > 0)) {
                await writeFrame(channel.path, dev, BATTERY_REQUEST);
            }
            pokes += 1;
            nextPoke = Date.now() + REPOKE_MS;
        }

        const frame = await readFrame(channel.path, dev, READ_SLICE_MS);
        if (frame.length === 0) continue;

        const reading = parseBatteryFrame(frame);
        if (reading) return reading;

        const status = parseStatusFrame(frame);
        if (status === true) {
            if (!connected) nextPoke = 0;
            connected = true;
            offInARow = 0;
        } else if (status === false) {
            connected = false;
            if (++offInARow >= OFF_ANSWERS) {
                throw new Error('mouse is off');
            }
        }
    }

    throw new Error('timeout waiting for battery response');
}

async function readDeviceBattery(logicalDevice) {
    const channels = getCommandChannels(logicalDevice);
    if (!channels.length) throw new Error('no command channel');

    let lastError = null;
    for (const channel of channels) {
        try {
            return logicalDevice.protocol === 'beken'
                ? await readFromBekenChannel(channel)
                : await readFromCompxChannel(channel);
        } catch (e) {
            if (!/cannot write/i.test(e.message)) throw e;
            lastError = e;
        }
    }
    throw lastError;
}

async function pollAtkBattery({ forceUsbScan = false } = {}) {
    let mice = await findAtkMice(forceUsbScan);

    if (mice.length === 0 && !forceUsbScan) {
        mice = await findAtkMice(true);
    }
    if (mice.length === 0) {
        return { status: 'disconnected', reason: 'Không tìm thấy receiver hoặc chuột' };
    }

    const tryReadAll = async (deviceList) => {
        let lastErr = null;
        let lastMouse = deviceList[0];

        for (const mouse of deviceList) {
            lastMouse = mouse;
            try {
                const reading = await readDeviceBattery(mouse);
                return {
                    status: 'online',
                    id: mouse.id,
                    product: mouse.product,
                    capacity: reading.capacity,
                    charging: reading.charging,
                    voltageMv: reading.voltageMv,
                };
            } catch (e) {
                lastErr = e;
            }
        }
        return { error: lastErr, mouse: lastMouse };
    };

    let res = await tryReadAll(mice);
    if (res.status === 'online') return res;

    const isStalePath = /cannot open|could not read/i.test(res.error?.message || '');
    if (isStalePath && !forceUsbScan) {
        invalidateCache();
        mice = await findAtkMice(true);
        if (mice.length > 0) {
            res = await tryReadAll(mice);
            if (res.status === 'online') return res;
        }
    }

    const msg = res.error?.message || 'unknown error';
    if (/mouse is off/i.test(msg)) {
        return { status: 'off', product: res.mouse?.product, reason: 'mouse is off' };
    }
    return { status: 'error', product: res.mouse?.product, reason: msg };
}

module.exports = {
    pollAtkBattery,
    findAtkMice,
    readDeviceBattery,
    parseBatteryFrame,
    parseStatusFrame,
    invalidateCache,
};