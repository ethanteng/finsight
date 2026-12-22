# Read-only API

Lets another app read one Ask Linc account: current totals, how they have moved,
and recent transactions. Routes are in `src/routes/v1.ts`, response shapes in
`src/services/read-only-api.ts`, keys in `src/services/api-keys.ts`, and the profile page's key
routes in `src/auth/api-key-routes.ts`.

Everything is read from what Ask Linc has already stored. A request never calls a
bank, a brokerage or a model, so polling costs nothing and shows nothing newer
than the last refresh.

## Keys

A key belongs to one account, never expires, and works until it is revoked. It can
only read `/api/v1`: it is refused everywhere else, and a signed-in session token is
refused here. Only a SHA-256 hash is stored, so a key is shown once, when it is created.

Any signed-in user can create one under **Account Settings > API Keys** on `/profile`
(`frontend/src/components/ApiKeys.tsx`), name it for the app that will use it, see when each was last
used, and revoke it. It is optional: nothing exists until they do. An account can have ten live keys.
The page calls `/api/api-keys`, which takes a session only, so a key cannot create or revoke keys.
The new key is masked from session recordings.

An operator can do the same from a shell:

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

The accounts and totals behind the Finances page, from the same loader. The page shows $0 for a
kind of account nobody has linked; here it is `null`.

```json
{
  "currency": "USD",
  "status": "current",
  "asOf": "2026-12-20T12:00:00.000Z",
  "oldestSourceAsOf": "2026-12-19T21:00:00.000Z",
  "computedAt": "2026-12-20T18:00:00.000Z",
  "netWorth": 20500,
  "netWorthLeavesOut": [],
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
- Connected investment account balances are in the summary's reporting currency. Other balances carry
  their own currency, or `null` if it is unknown.
- `debt`, and the balance of an account in the `debt` group, are positive amounts owed.
- `null` means unknown, never zero. `cash`, `investments` and `debt` are `null` when no account of
  that kind is linked or entered, or none of them has a readable balance. `0` means an account says zero.
- `netWorthLeavesOut` lists which of `cash`, `investments` and `debt` are unknown, so `netWorth` does
  not include them. A known `homeValue` also contributes to `netWorth`, including when all three account
  balance kinds are unknown. `netWorth` is `null` when there are no known balances or home value.
- `status` is `current`, `stale`, `partial` or `unavailable`, for the snapshot as a whole.
- `asOf` is when a source last reported something new; `oldestSourceAsOf` is how old the oldest one is.
  Each account has its own `asOf`. Balances the user entered have no source time and count in neither.
- `warnings` says what may be missing or out of date, such as `reconnect-required`.

### `GET /api/v1/history?from=&to=`

One point per day Ask Linc recorded, oldest first. Defaults to the last 365 days.

```json
{
  "from": "2026-12-01", "to": "2026-12-02",
  "points": [
    {
      "date": "2026-12-01", "currency": "USD",
      "status": "current", "oldestSourceAsOf": "2026-12-01T09:00:00.000Z",
      "netWorth": 20100, "netWorthLeavesOut": [],
      "cash": 900, "investments": 19700, "debt": 500, "homeValue": null,
      "warnings": []
    }
  ]
}
```

A day with no record is absent rather than filled in. Connecting or removing an account
moves the totals on that day; it is not a gain or a loss.

- `status`, `oldestSourceAsOf`, `netWorthLeavesOut` and `null` mean what they do in the summary, for
  that day. `status` is `null` on days recorded before Ask Linc kept it.
- A `partial` or `unavailable` day carries a warning: a source was down, so an account may be missing
  from its totals. Do not read the change from the day before as a gain or a loss.
- A zero is only reported when an account still in Ask Linc recorded a value of that kind that day.
  Days before per-account values were recorded give `null` instead.

### `GET /api/v1/transactions?limit=&from=&to=`

Newest first, across bank, card and investment accounts. `limit` is 1 to 500, default 50;
`hasMore` says whether the limit left any out.

```json
{
  "computedAt": "2026-12-20T18:00:00.000Z",
  "status": "current",
  "oldestSourceAsOf": "2026-12-19T21:00:00.000Z",
  "coverageStartDate": "2026-01-15",
  "transactions": [
    {
      "id": "...", "date": "2026-12-19", "description": "Grocer", "merchant": null,
      "amount": -60, "currency": "USD", "type": "expense", "category": "Groceries",
      "pending": false, "accountId": "...", "accountName": "Everyday checking"
    }
  ],
  "hasMore": true,
  "warnings": []
}
```

- `amount` is positive when money came into the account and negative when it left, on every kind of account.
- The amount follows the stored provider sign independently of the transaction type. The exception is a
  bank or card row last synced before August 14, 2026, when that sign was not stored. One can appear only
  when every bank connection failed and the snapshot fell back to stored rows. Its direction comes from
  its type, and the `amount` of a transfer or an unclassified row is `null`, because its direction is unknown.
- To total spending, use `type`, not the sign: a transfer or a card payment moves money without being spending. The types are in [the financial truth contract](FINANCIAL_TRUTH_CONTRACT.md#2-transaction-semantics). `null` could not be classified.
- The stored snapshot contains posted transactions only. `pending` is always `false`.
- `status` and `oldestSourceAsOf` describe the snapshot's source observations, as in the summary.
  A legacy snapshot may have `null` status.
- `coverageStartDate` is the earliest established history date for cash-flow coverage, or `null` when
  coverage is unknown. Individual accounts may have shorter histories. Only transactions in the stored
  snapshot's window (ending at `computedAt`) are available.
- `warnings` describes unknown coverage, stale or unavailable sources, and requests extending outside
  the known window. `hasMore` describes the requested limit only. Activity outside coverage and
  activity from missing sources remain unknown even when the list is empty.

## Changing it

Apps outside this repository depend on these shapes. Add fields freely. Renaming one,
removing one or changing what it means needs a `/api/v2`. Never add a route here that
changes anything.
