# The Bitcoin rail: turning it on, stopping it, and what its alarms ask for

Test networks only: `RAILS_BITCOIN_NETWORK=bitcoin` stops the engine at boot. How the rail works is in `docs/Technical
Architecture.md`, *The Bitcoin rail*; what stands between it and mainnet is section H of `docs/Mainnet-Readiness.md`.

## Never go back to an engine without the rail while a BTC deal exists

An engine from before the rail does not know that a deal is in BTC. Its public payout pass reads a BTC deal's addresses in
the USD mirror, finds zero, and once the deal is over closes their keys. What mBTC is there, or comes later, is then paid to
nobody: a closed key is never read again. Rolling back the engine alone, without the database, is therefore unsafe from the
first BTC deal on, whatever its state.

**To stop Bitcoin, keep this version of the engine and take the rail's settings away:** remove `RAILS_BITCOIN_NETWORK` from
its `.env` and restart it. BTC is then offered to nobody, a BTC deal is left alone with its addresses open and is said in the
error log, and everything in USD and fiat runs as before. Deposits already on their way are credited once the rail is on
again: a payment is judged by when it was first seen, so put it back within the 30 days of the deposits that are open.

To go back further than that, first see that there is no BTC deal: `select id, state from deals where currency = 'BTC'` must
be empty. If it is not, fix forward.

## Turning it on

In this order. Each step can be repeated.

1. Back up the database, on the host, as `apps`. The password goes through the environment, never a command line; the file is
   readable by its owner only; `pg_restore --list` proves it can be read. Use a `pg_dump` of the server's major version or later.

   ```bash
   ( umask 077; set -e; mkdir -p ~/backups
     url="$(/home/apps/openbao/bin/settlx-secret DATABASE_URL)"
     vars="$(URL="$url" node -e '
       const u = new URL(process.env.URL), d = decodeURIComponent;
       const q = (s) => "\x27" + s.replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
       console.log("export PGHOST=" + q(u.hostname) + " PGPORT=" + q(u.port || "5432") + " PGUSER=" + q(d(u.username))
         + " PGPASSWORD=" + q(d(u.password)) + " PGDATABASE=" + q(u.pathname.slice(1)));')"
     eval "$vars"
     f=~/backups/settlx-$(date +%Y%m%d-%H%M%S).dump
     pg_dump -Fc -f "$f"; chmod 600 "$f"; pg_restore --list "$f" > /dev/null; ls -l "$f" )
   ```
2. Deploy: `ops/deploy-deal-engine.sh`. It installs the new dependencies, applies the migrations (0045, 0046 and 0047 are the
   rail's) before the new engine starts, and fails unless `/health` answers and goes on answering. A migration that says
   `lock timeout` met a long transaction on the deals: nothing of it was applied, run the script again. The rail is off:
   nothing names its network.
3. Make the two secrets inside OpenBao, from the operator's machine, nobody seeing them:
   `ops/openbao/remote new-seed HOST SHARE SHARE RAILS_BITCOIN_DEPOSIT_SEED`, then the same with
   `RAILS_BITCOIN_TREASURY_KEY`. Take a snapshot off the host at once (`ops/openbao/remote snapshot HOST DIR`).
   The seed can never be replaced while a deposit address exists: the engine refuses another one.
4. Stop the engine (`sudo systemctl stop settlx-deal-engine`): on the devnet the script signs with the relay's key, and the
   engine keeps that key's nonce in its memory, so the two would collide. Run `npm run btc:token`, once. **Before anything
   else, write down the address it prints first (`mBTC deployed at …`)** and put it in `.env` as `SECUREX_BTC_TOKEN`: only
   that setting stops a second run from deploying a second token. If it failed after that line, do not run it again: keep
   the address, and see what is missing (the Issuer's `MINTER_ROLE`, which the rail checks before it turns on).
5. Set `RAILS_BITCOIN_ESPLORA_URLS` (two, of different operators) and `RAILS_BITCOIN_NETWORK`, and start the engine.
6. The log says `rails running:` with the Bitcoin network in it. If it says `THE RAIL IS OFF`, it says why: see below.
7. Send the treasury a float before the first deposit, 0.01 BTC say, in one output. Its address is `hot.address` of the
   Bitcoin entry of `GET /v1/rails/reserves`. Nothing refills this treasury, and the 0.2% kept of a small deposit does not
   cover its sweep and the change a payment keeps.
8. Build and deploy the web, with the engine's own `SECUREX_PQ_VERIFIER` (from its `.env`) pinned in it. Without the pin the
   published app refuses to sign any hybrid deal, in USD as in BTC:

   ```bash
   cd apps/web && SETTLX_BASE=app VITE_SECUREX_PQ_VERIFIER=0x… npm run build
   grep -rlF 0x… dist/assets      # must name a file: the pin is in the build. The same address, letter for letter
   ```

   After publishing, ask the site itself: fetch the `main-….js` that its `index.html` names and look for the address in it.

Run one engine only. The Bitcoin pass takes a database lock, but the hot wallet's transactions, the public payouts and the
rate limits of the alarms are serialised inside one process.

## What the alarms ask for

All are at error level in `journalctl -u settlx-deal-engine`, the same one at most every 15 minutes while it lasts.

| It says | What to do |
|---|---|
| `THE RAIL IS OFF: RAILS_BITCOIN_NETWORK is set and … is not` | A setting is missing, or the key manager did not give a secret. If OpenBao is locked, unlock it. The engine asks again every minute and says when the rail is on again; no restart is needed for a secret, one is for a value in `.env` |
| `THE RAIL IS OFF: SECUREX_BTC_TOKEN …` | The address is not the mBTC mirror, its Issuer cannot mint it, or SecureX does not answer. Compare it with the audit row `BTC_MIRROR_DEPLOYED` |
| `THE RAIL IS OFF: RAILS_BITCOIN_DEPOSIT_SEED is not the seed …` | The seed was changed. Put the one that opened the addresses back |
| `no Esplora URL answered …` | The explorers are down or on another chain. Nothing is lost while they are; the other rails' passes wait about 10 seconds longer for each URL that hangs |
| `… failed 3 passes in a row` | The step named does nothing until it works; the message carries the error. `Too many unspent transaction outputs`: the treasury has more outputs than the explorer lists (500 by default). See *Too many small outputs* |
| `the treasury cannot pay a payout, whatever confirms` | Send the treasury at least `shortSats` |
| `a payout is not started, nothing of it is burned: the treasury is in too many small outputs`, `a burned payout cannot be paid: the treasury is in too many small outputs` | See *Too many small outputs* |
| `the platform pays … sat of miner fee above the quote of a payout` | Nothing: it was paid within `RAILS_BITCOIN_MAX_PLATFORM_FEE`. Often, the treasury should be consolidated |
| `a confirmed sweep left the best chain`, `REORGED_AFTER_CREDIT`, `REORGED_AFTER_PAY` | A reorg. The engine sends its own transactions again and never mints or pays twice. Watch that they confirm; one refused for good needs a decision |
| `a credited deposit cannot be swept: its index does not derive its address` | Its key is not in the seed of now. Its mBTC is minted and its bitcoin is not in the treasury: find the seed it was opened under |
| `EXPIRED_INTENT` | Bitcoin came more than 30 days after its address was opened. It is not credited: settle it with the buyer. Nothing in the engine sends it back |

### Too many small outputs

Each payment spends whole outputs of the treasury and each one costs the miner fee of about 58 vB. A payout that needs many
is paid with a little of the platform's own, at most `RAILS_BITCOIN_MAX_PLATFORM_FEE` satoshis above its quote. One that even
this does not cover, or that needs more than 20 outputs, is not started and nothing of it is burned. There is no consolidation yet (H33). Send the
treasury one output of at least the figure the alarm gives, and the payout goes on the next pass. To join the small ones,
stop the rail as above, spend them from the treasury key in one transaction to the treasury's own address, let it confirm, and
turn the rail on again; do it only while no payment is open (`GET /v1/rails/bitcoin/unconfirmed` is empty and no Bitcoin payout is
stuck or held).
