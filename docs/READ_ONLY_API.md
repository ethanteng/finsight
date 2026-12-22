# Read-only API

Lets another app read one Ask Linc account: current totals, how they have moved,
and recent transactions. Routes are in `src/routes/v1.ts`, response shapes in
`src/services/read-only-api.ts`, keys in `src/services/api-keys.ts`.

Everything is read from what Ask Linc has already stored. A request never calls a
bank, a brokerage or a model, so polling costs nothing and shows nothing newer
than the last refresh.

## Keys

A key belongs to one account, never expires, and works until it is revoked. It can
only read `/api/v1`: it is refused everywhere else, and a signed-in session token is
refused here. Only a SHA-256 hash is stored, so a key is shown once, when it is created.

```bash
npm run api-keys -- create --user you@example.com --name "Home dashboard"
npm run api-keys -- list --user you@example.com
npm run api-keys -- revoke --user you@example.com --id <key id>
```

The script uses `DATABASE_URL` from the environment, then `.env.local`, and prints the
database host before it does anything. The `add_api_keys` migration has to be deployed first.

A key stops working while its account is deactivated, canceled or waiting on its
verification code, the same as signing in. Deleting the account deletes its keys.

**Keep the key on a server.** Anyone holding it can read the account's finances. CORS
does not admit other websites, so a browser page on another domain cannot call the
API directly; have that app's own server call it.

## Requests

```bash
curl -H "Authorization: Bearer $LINC_API_KEY" https://<backend host>/api/v1/summary
```

Each key may make 60 requests a minute (`READ_ONLY_API_RATE_LIMIT`). Dates are
`YYYY-MM-DD`. Errors are `{ "error": "..." }`:

| Status | Meaning |
|---|---|
| 400 | A parameter is not usable; the message says which |
| 401 | No key, an unknown or revoked key, or an account that cannot sign in |
| 403 | The account has not verified its email address |
| 404 | `code: "NO_DATA"`: the account has no financial snapshot yet |
| 429 | Over the rate limit |

### `GET /api/v1/summary`

The totals and accounts on the Finances page, from the same loader.

```json
{
  "currency": "USD",
  "status": "current",
  "asOf": "2026-12-20T12:00:00.000Z",
  "computedAt": "2026-12-20T18:00:00.000Z",
  "netWorth": 20500,
  "cash": 1000,
  "investments": 20000,
  "debt": 500,
  "homeValue": null,
  "accounts": [
    {
      "id": "...", "name": "Everyday checking", "institution": "Bank",
      "group": "cash", "type": "checking", "balance": 1000, "currency": "USD",
      "asOf": "2026-12-20T12:00:00.000Z", "isStale": false
    }
  ],
  "warnings": []
}
```

- `investments` is the portfolio value.
- `debt`, and the balance of an account in the `debt` group, are positive amounts owed.
- `null` means unknown, never zero.
- `status` is `current`, `stale`, `partial` or `unavailable`, for the snapshot as a whole.
- `asOf` is when a source last reported something new. Accounts can be older; each has its own `asOf`.
- `warnings` says what may be missing or out of date, such as `reconnect-required`.

### `GET /api/v1/history?from=&to=`

One point per day Ask Linc recorded, oldest first. Defaults to the last 365 days.

```json
{
  "from": "2026-12-01", "to": "2026-12-02",
  "points": [
    { "date": "2026-12-01", "currency": "USD", "netWorth": 20100, "cash": 900, "investments": 19700, "debt": 500, "homeValue": null }
  ]
}
```

A day with no record is absent rather than filled in. Connecting or removing an account
moves the totals on that day; it is not a gain or a loss.

### `GET /api/v1/transactions?limit=&from=&to=`

Newest first, across bank, card and investment accounts. `limit` is 1 to 500, default 50;
`hasMore` says whether the limit left any out.

```json
{
  "computedAt": "2026-12-20T18:00:00.000Z",
  "transactions": [
    {
      "id": "...", "date": "2026-12-19", "description": "Grocer", "merchant": null,
      "amount": -60, "currency": "USD", "type": "expense", "category": "Groceries",
      "pending": false, "accountId": "...", "accountName": "Everyday checking"
    }
  ],
  "hasMore": true
}
```

- `amount` is positive when money came into the account and negative when it left, on every kind of account.
- To total spending, use `type`, not the sign: a transfer or a card payment moves money without being spending. The types are in [the financial truth contract](FINANCIAL_TRUTH_CONTRACT.md#2-transaction-semantics). `null` could not be classified.
- Pending transactions are included and marked. One is usually replaced by a posted transaction with a different `id`.
- Only transactions still in the stored snapshot's window are available.

## Changing it

Apps outside this repository depend on these shapes. Add fields freely. Renaming one,
removing one or changing what it means needs a `/api/v2`. Never add a route here that
changes anything.
