# AgentHub DSH account balance bridge

This Host-only DSH plugin reads the signed-in DSH account wallet balance with the DSH account service and writes only the projected wallet amounts to a local JSON file for AgentHub. It never writes credentials or tokens.

Install this directory with DSH **Plugins → Add plugin**. The plugin refreshes every minute by default.

Default output: `%APPDATA%\AgentHub Console\dsh-account-balance.json`. Override with the plugin row `outputFile` or the `AGENTHUB_DSH_BALANCE_FILE` environment variable.

The file contains `schemaVersion`, `source`, `status` (`ready`, `failed`, or `signed_out`), `fetchedAt`, `value` (recharge wallets), and `bonusWallets` (bonus wallets). Only `CNY`/`USD` and balance strings are retained.