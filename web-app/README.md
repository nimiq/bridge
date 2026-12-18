# Bridge Web App

A web app for the bridge between Nimiq and an EVM chain: Polygon or Ethereum, or their testnets.
Users connect the [Nimiq Hub](https://hub.nimiq.com) and an EVM wallet such as MetaMask, sign with
their own accounts, and watch each step of a transfer as it happens on both chains.

**The server has no keys and moves no funds.** It reads the chains, prepares what the wallets sign,
checks it as [`python-bridge-tool`](../python-bridge-tool) does, and passes signed Nimiq
transactions on. It keeps nothing about its users and has nothing to configure from the browser.

## Install

In this directory, as everything below, and in a virtual environment:

```bash
python3 -m venv ../venv
. ../venv/bin/activate
./install.sh
```

Builds the page with [Vite+](https://viteplus.dev), then installs the sibling `python-bridge-tool`
and this package, both editable. Python 3.10+ and Node 22.18+, with pnpm (or `corepack`, which newer
versions of Node come without). The server adds no third-party packages to the bridge tool's; the
page's packages are only used to build it. `bridge-web-app` will not start until the page is built: after
a change to it, run `pnpm build`.

To work on the page, run `pnpm dev` next to a running `bridge-web-app`. It serves the page with hot
reload on its own port, at the root and at each bridge's name as the server does, and passes `/api`
on to `bridge-web-app` on port 8090.

## Run

```bash
bridge-web-app --config config.toml
```

Then open <http://127.0.0.1:8090>.

The file is a `bridge-tool` [`config.toml`](../python-bridge-tool/config.example.toml) that names
the endpoints and all contracts of a deployed bridge, `evm_oracle_start_block` included. It is read
once, at startup. **Leave `[keys]` out**: they are ignored, and have no business on a public server.

| Flag | Default | Notes |
|---|---|---|
| `--config PATH` | *required* | Once for each bridge, or a directory for all its `.toml` files. See below |
| `--hub-url URL` | the network's Hub | `https://hub.nimiq.com` on mainnet, `https://hub.nimiq-testnet.com` on testnet, `https://hub.bridge.nimiq-devnet.com` on the public `bridge-devnet`, `http://localhost:8080` on the local `devnet` |
| `--host HOST` | `127.0.0.1` | |
| `--port PORT` | `8090` | |
| `--data DIR` | `data` | What was read from the EVM chains, `index-<bridge>.json` for each bridge. May be deleted |
| `--log-level LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING`, `ERROR` |

### Several bridges

One server can serve the bridges of one Nimiq network, such as the one to Polygon Amoy and the one to
Ethereum Sepolia:

```bash
bridge-web-app --config amoy.toml --config sepolia.toml
```

- **A bridge is named after its EVM chain**, `network.evm_chain` in its file: `polygon-amoy`,
  `ethereum-sepolia`. Its page is at that name, <http://127.0.0.1:8090/ethereum-sepolia/>, and so is
  its part of the API. So a server has one bridge for each chain, and refuses two.
- **The first one is where a first visit leads.** The root goes on to the bridge that the browser
  was on last, else to the first `--config`. A directory stands for its `.toml` files in the order
  of their names.
- **One Nimiq network.** The bridges share the Hub, the faucet and the user's Nimiq account. Files of
  two networks are refused: run a server for each.
- **The page offers the other bridges** in its header, or in its menu where the header has no room.
  Going to another one loads the page anew: its wallets are made for one bridge's contracts. The
  accounts stay connected, each bridge keeps its own transfers in the browser, and the page says if
  one is still open on a bridge that it is not on.
- Each bridge reads its own chain, with its own relayer and its own limits of work. One whose node
  is down does not stop the others.

A server of an earlier version kept `data/index.json`. Its bridge takes that file over at the first
start, as `index-<bridge>.json`.

### What it needs around it

- **A Nimiq node with a history index**, and at best its own: the server asks it for transactions by
  hash and by address. An EVM endpoint that serves `eth_getLogs` over 1,000 blocks. A relayer.
- **A Keyguard that knows the bridge.** The Keyguard signs only for the bridges in its
  `NIMIQ_BRIDGES`. Until yours is listed there, every lock and release is refused. With several
  bridges, each has to be listed.
- **Time, once.** At its first start the server reads all burns of each bridge since its
  `evm_bridge_start_block`, and refuses new transfers on it until it is through. The status page
  shows how far it is.

### On the public internet

Keep the server on `127.0.0.1` and put a reverse proxy in front of it, which has to provide:

- **TLS.** Wallets and the Hub work with secure origins only.
- **Rate limits per client.** The server limits its work as a whole and shares equal requests, but
  one client can still use up that whole. `POST /api/*/prepare/*` is the expensive part.
- **A domain of its own.** The page asks people to sign. Do not share its origin with anything else.

The server writes no access log, as that would tie visitors' IP addresses to their accounts on both
chains. Mind that in the proxy's.

### With Docker

[`Dockerfile`](Dockerfile) builds the page and the server into one image. Build it from the
repository's root, as the server needs `python-bridge-tool`:

```bash
docker build -f web-app/Dockerfile -t bridge-web-app .
docker run -p 127.0.0.1:8090:8090 -v "$PWD/config.toml:/etc/bridge-web-app/config.toml:ro" -v bridge-web-app:/data bridge-web-app
```

- The server serves every `.toml` file in `/etc/bridge-web-app`, in the order of their names: mount
  one more for one more bridge, such as `10-amoy.toml` and `20-sepolia.toml`.
- The server runs as user 1001, which has to be able to read `config.toml`.
- `localhost` in `config.toml` is the container itself. Name the nodes and the relayer by addresses
  that it can reach.
- `/data` holds the indexes. Without a volume there, each new container reads all burns again.
- Flags such as `--hub-url` go after the image's name.

In [Coolify](https://coolify.io), as an application from this repository:

| Setting | Value |
|---|---|
| Build strategy | Dockerfile |
| Base Directory | `/` |
| Dockerfile Location | `/web-app/Dockerfile` |
| Ports Exposes | `8090` |
| Domain | one of its own, with `https://` |
| Persistent Storage, File Mount | `/etc/bridge-web-app/config.toml`, with the configuration as its content. One more file there for each further bridge |
| Persistent Storage, Volume Mount | `/data` |
| Healthcheck | leave it off: the image has its own, and no `curl` for Coolify's |

Coolify's proxy provides TLS. Rate limits have to be added, as a
[middleware](https://coolify.io/docs/knowledge-base/proxy/traefik/custom-middlewares) of it. Keep its
access log off. Restart the application after a change to `config.toml`.

## How a transfer runs

Each transfer is two transactions, one on each chain, and the user approves both:

| Direction | First | Then |
|---|---|---|
| Nimiq → EVM | Lock NIM, signed in the Hub | Mint wNIM, sent by the EVM wallet |
| EVM → Nimiq | Burn wNIM, sent by the EVM wallet | Release NIM, signed in the Hub |

The destination is always the user's own connected address: only its key can redeem the transfer.
Minting and burning cost gas on the EVM chain. Ledger accounts of the Hub cannot sign for the bridge.

**The second half can be a long wait.** A release waits for the EVM chain's finality, minutes on
Ethereum. On Ethereum the oracle stores only Nimiq's election blocks, so a mint can be up to
12 hours away. The page says when to come back, and by when: Nimiq nodes prune the proof after
about a day.

**One open transfer in each direction, on each bridge.** The bridge numbers transfers by destination, and a new one
takes the number after the last *redeemed* one. Two open transfers to one address share a number,
and only one of them can ever be redeemed. So a second one is refused: by the page, across its tabs;
by the server when it prepares a transfer, from what is on chain; and for locks once more when they
are sent, since another device may have made one after this one was signed.

One gap is left. A burn goes from the wallet straight to the EVM chain, so the server sees it only
once it is mined. Do not approve burns to the same address on two devices at the same time.

Transfers are kept in the browser's `localStorage`, and a signed lock is there before it is sent. If
it is not clear whether it went out, the page offers to send the same one again. That is safe: it is
the same transaction, and the server does not send it if its number is used by then.
Unfinished transfers are also looked up on the chains, so they turn up on another device, or after
the browser forgot them.

**Transfers by others.** Anyone can send a transfer to anyone's address, and it takes the same number
as the user's own next one. The server cannot tell a stranger's dust from a transfer the user made
with another account. So it names them, and the user either redeems them first, or says that they
give them up before starting a transfer. They cannot be redeemed while an own one is open, nor the
other way round.

**Redeemed, or replaced.** The chains only count what was redeemed. If several transfers carried the
number, and the page did not redeem this one itself, it says that the outcome is unclear instead of
reporting a success.

Not offered here: sponsored mints, fees, and releases without the relayer. Use `bridge-tool`.

## API

Everything is public chain data, so there is no login. Errors are `{"error", "code"}`. All but the
first two routes are of one bridge, below its name: `/api/polygon-amoy/config`. A name that the
server does not serve is a 404 with the code `no-bridge`.

| Route | |
|---|---|
| `GET /api/health` | The server alone |
| `GET /api/bridges` | The bridges, the first one first: name, label, and the `scope` the browser keeps its transfers under |
| `GET /api/{bridge}/config` | Networks, contracts, the Hub, and the same list of bridges. Never an RPC URL: those can hold API keys |
| `GET /api/{bridge}/status` | The chains, the relayer and the index |
| `GET /api/{bridge}/accounts`, `/transfers`, with `?nimiq=&evm=` | Balances; transfers not redeemed yet |
| `GET /api/{bridge}/locks/{hash}`, `/burns/{hash}`, `/transactions/{nimiq,evm}/{hash}` | How far it is |
| `POST /api/{bridge}/prepare/{lock,mint,burn,release}` | What the wallet has to sign |
| `POST /api/{bridge}/send/{lock,release}` | Push a signed transaction, of this bridge only |

After a 4xx from `send` this request did not send the transaction; after a 5xx it may have.

`prepare/lock` and `prepare/burn` answer 409 with the `transfers` in the way: `unfinished` for the
user's own, `foreign` for those of others, which go away when named in `ignore`.

## Test

```bash
pip install -e '.[dev]'
```

```bash
pytest
```

```bash
pnpm install
pnpm test
```

`pnpm test` runs the page's tests with Vitest. Lint and format as the sibling package does, with
`ruff check .` and `black --check .`; the page with `pnpm check`, and `pnpm fix` to apply what it
can. The tests of the built page are skipped until `pnpm build` has run, unless
`BRIDGE_WEB_APP_REQUIRE_PAGE` is set.

### The preview

```bash
python tests/preview/serve.py
node tests/preview/check.ts
```

The first one shows the built page in any state, such as
<http://127.0.0.1:8099/?state=B-lock-ready>, without a chain, a wallet or a relayer. The second one
builds the page, opens every state in many sizes in Chrome, takes pictures, and fails if something
is cut off, too small, or does not behave. That takes several minutes, less with `--only` and
`--sizes`. [Its README](tests/preview/README.md) has the states and the rules. CI runs it for some of
the states, in two sizes: run all of it after a change to the page's looks.

### On a devnet

[`tests/e2e`](../tests/e2e) starts both chains and deploys a bridge. The Hub and the Keyguard need
local changes to sign for it: `nimiqNetworkId` and `NIMIQ_NETWORK_ID` 7 in their local configurations,
and the deployed contracts in the Keyguard's `NIMIQ_BRIDGES`. The relayer of the devnet takes port
8080, so serve the Hub on another and pass it as `--hub-url`.

## The page's packages

Only Vue and the Hub's client end up in the page; the rest builds and checks it. All are pinned to
exact versions, what they need in `pnpm-lock.yaml`. pnpm refuses any that is younger than three days.
To update one, say `vue-tsc`:

```bash
pnpm add -D --save-exact vue-tsc@VERSION
pnpm check && pnpm test && node tests/preview/check.ts
```

Commit `package.json` and `pnpm-lock.yaml` together. Three need more than that:

- `vite-plus` brings its own Vite and Vitest. The `overrides` in `pnpm-workspace.yaml` name them, too:
  set them to the versions in the new `package.json` of `vite-plus`.
- `typescript` is `typescript-native-bridge`, and is in those `overrides` as well.
- `vue` is a release candidate of 3.6, as the components use its Vapor mode. If that ever gets in the
  way, regular Vue is the way back, and was tried: `vue` 3.5, no `vapor` in the components'
  `<script setup vapor>`, `createApp` for `createVaporApp` in `main.ts`, and `Component` for
  `VaporComponent` in `env.d.ts`. The page looked the same.

## Licences

The page's font is [Archivo](https://github.com/Omnibus-Type/Archivo), under the SIL Open Font
License, which is served with it as `/static/OFL.txt`. `pnpm build` writes the licences of the
packages that are part of the page to `/static/LICENSES.md`. The Nimiq Hub's client is
[vendored](frontend/src/vendor/README.md), under the Apache License 2.0, which is served as
`/static/Apache-2.0.txt`. `vite.config.ts` adds the client to `LICENSES.md`.
