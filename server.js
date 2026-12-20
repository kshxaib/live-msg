const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const isProduction = !!process.env.RENDER || !!process.env.PORT;
const AMAZON_DB_PATH = path.join(__dirname, 'amazon_numbers.json');
let messages = [];

// Load / Save persistent JSON DB for Amazon numbers
function loadAmazonDb() {
    try {
        if (fs.existsSync(AMAZON_DB_PATH)) {
            const raw = fs.readFileSync(AMAZON_DB_PATH, 'utf8');
            return raw.trim() ? JSON.parse(raw) : {};
        }
    } catch (e) {
        console.error('Failed to read amazon_numbers.json:', e.message);
    }
    return {};
}

function saveAmazonDb(db) {
    try {
        fs.writeFileSync(AMAZON_DB_PATH, JSON.stringify(db, null, 2), 'utf8');
    } catch (e) {
        console.error('Failed to write amazon_numbers.json:', e.message);
    }
}

function normalizePhone(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : digits;
}

function formatNow() {
    return new Date().toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
    });
}

let amazonDb = loadAmazonDb();

function broadcast(obj) {
    const msg = JSON.stringify(obj);
    wss.clients.forEach((client) => {
        if (client.readyState === 1) {
            client.send(msg);
        }
    });
}

function sendJson(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', (chunk) => {
            body += chunk;
            if (body.length > 1e5) req.destroy();
        });
        req.on('end', () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch (e) {
                reject(e);
            }
        });
        req.on('error', reject);
    });
}

// Helper to get local Wi-Fi / LAN IP
function getLocalIp() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return '127.0.0.1';
}

// 1. HTTP Server
const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    // Amazon Number Duplicate Check API
    if (pathname === '/api/amazon/count' && req.method === 'GET') {
        return sendJson(res, 200, { count: Object.keys(amazonDb).length });
    }

    if (pathname === '/api/amazon/list' && req.method === 'GET') {
        return sendJson(res, 200, {
            count: Object.keys(amazonDb).length,
            numbers: amazonDb
        });
    }

    if (pathname === '/api/amazon/check' && req.method === 'GET') {
        const norm = normalizePhone(urlObj.searchParams.get('number'));
        if (norm.length !== 10) {
            return sendJson(res, 400, { error: 'Enter a valid 10-digit mobile number.' });
        }
        const existing = amazonDb[norm] || null;
        return sendJson(res, 200, {
            number: norm,
            duplicate: !!existing,
            record: existing,
            count: Object.keys(amazonDb).length
        });
    }

    if (pathname === '/api/amazon/check' && req.method === 'POST') {
        try {
            const body = await readJsonBody(req);
            const norm = normalizePhone(body.number);
            if (norm.length !== 10) {
                return sendJson(res, 400, { error: 'Enter a valid 10-digit mobile number.' });
            }

            if (amazonDb[norm]) {
                return sendJson(res, 200, {
                    number: norm,
                    duplicate: true,
                    record: amazonDb[norm],
                    count: Object.keys(amazonDb).length
                });
            }

            const record = {
                raw: '+91 ' + norm,
                number: norm,
                platform: 'amazon',
                status: 'used',
                firstSeen: formatNow(),
                createdAt: Date.now()
            };

            amazonDb[norm] = record;
            saveAmazonDb(amazonDb);

            const count = Object.keys(amazonDb).length;
            broadcast({ type: 'AMAZON_COUNT', count });

            return sendJson(res, 200, {
                number: norm,
                duplicate: false,
                saved: true,
                record,
                count
            });
        } catch (e) {
            return sendJson(res, 400, { error: 'Invalid request body.' });
        }
    }

    const filePath = path.join(__dirname, 'index.html');
    fs.readFile(filePath, (err, content) => {
        if (err) {
            res.writeHead(500);
            res.end('Error loading index.html');
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(content);
    });
});

// 2. WebSocket Server
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
    // Send message history to newcomer
    ws.send(JSON.stringify({
        type: 'INIT_HISTORY',
        messages: messages,
        amazonCount: Object.keys(amazonDb).length
    }));

    ws.on('message', (data) => {
        try {
            const parsed = JSON.parse(data.toString());
            if (parsed.type === 'NEW_MESSAGE') {
                messages.push(parsed.payload);
                wss.clients.forEach((client) => {
                    if (client.readyState === 1) {
                        client.send(JSON.stringify({
                            type: 'NEW_MESSAGE',
                            payload: parsed.payload
                        }));
                    }
                });
            } else if (parsed.type === 'CLEAR') {
                messages = [];
                wss.clients.forEach((client) => {
                    if (client.readyState === 1) {
                        client.send(JSON.stringify({ type: 'CLEAR' }));
                    }
                });
            }
        } catch (e) {
            console.error('Error handling message:', e);
        }
    });
});

// Start Server
server.listen(PORT, '0.0.0.0', () => {
    if (isProduction) {
        console.log(`Server is running in production on port ${PORT}`);
        return;
    }

    const localIp = getLocalIp();

    console.log(`Server is running!`);
    console.log(``);
    console.log(`Local:        http://localhost:${PORT}`);
    console.log(`Same Wi-Fi:   http://${localIp}:${PORT}`);
    console.log(``);
    console.log(`Generating public link for friends on mobile data...`);

    // Start public tunnel via Pinggy SSH (zero password, works on mobile data globally)
    const tunnel = spawn('ssh', [
        '-p', '443',
        '-o', 'StrictHostKeyChecking=no',
        '-R0:localhost:3000',
        'a.pinggy.io'
    ]);

    let linkPrinted = false;

    function parseOutput(data) {
        if (linkPrinted) return;
        const text = data.toString();
        const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.(free\.pinggy\.net|run\.pinggy-free\.link)/);
        if (match) {
            linkPrinted = true;
            console.log(``);
            console.log(`--------------------------------------------------`);
            console.log(`Share this link with your friend (Mobile Data / Internet):`);
            console.log(match[0]);
            console.log(`--------------------------------------------------`);
            console.log(``);
        }
    }

    tunnel.stdout.on('data', parseOutput);
    tunnel.stderr.on('data', parseOutput);

    tunnel.on('error', (err) => {
        console.log(`(Public tunnel could not start automatically: ${err.message})`);
    });

    // Cleanup on Ctrl+C
    process.on('SIGINT', () => {
        tunnel.kill();
        process.exit();
    });
});
