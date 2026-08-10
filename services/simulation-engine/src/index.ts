import 'dotenv/config';
import http from 'http';
import { initStore } from './store.js';
import { startScheduler, launchSimulation, listSimulations, kickScheduler } from './scheduler.js';
import { SCENARIOS, CURRENCIES, PRODUCT_TYPES, INCOTERMS, DELAY_PROFILES } from './scenarioMeta.js';

const PORT = 3001;
const DEAL_ENGINE_URL = process.env.DEAL_ENGINE_URL ?? 'http://localhost:3000';

initStore();
startScheduler(DEAL_ENGINE_URL);

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); }
      catch (e) { reject(new Error('invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer((req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && req.url === '/simulations') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(listSimulations()));
    return;
  }

  // Lets the dashboard's "test creator" form build itself from the same
  // enums deal-engine's createDealSchema enforces, instead of duplicating
  // them and silently drifting out of sync.
  if (req.method === 'GET' && req.url === '/meta') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ scenarios: SCENARIOS, currencies: CURRENCIES, productTypes: PRODUCT_TYPES, incoterms: INCOTERMS, delayProfiles: DELAY_PROFILES }));
    return;
  }

  // Parameterized run: { scenario, params: { buyerCountry, sellerCountry, amount, ... }, delayProfile }
  if (req.method === 'POST' && req.url === '/simulations/run') {
    readJsonBody(req).then(({ scenario, params, delayProfile }) => {
      if (!scenario) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'scenario is required' }));
        return;
      }
      const sim = launchSimulation(scenario, params ?? {}, delayProfile ?? 'fast');
      kickScheduler();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(sim));
    }).catch(err => {
      res.writeHead(400);
      res.end(JSON.stringify({ error: err.message }));
    });
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.log(`Simulation Engine API listening on port ${PORT}`);
});
