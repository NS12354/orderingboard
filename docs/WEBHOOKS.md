# Menu and ordering webhooks

This page is the contract between the ordering board and the two external workflows:

- the **menu workflow** reads a restaurant's own online ordering site and returns its menu;
- the **ordering workflow** places a real pickup order on that site and pays with the company's approved payment method.

Until those workflows exist, **test mode** uses built-in mocks (`api/mock.js`) that follow the same contract.

## Modes and settings

All settings are Vercel environment variables. Secrets are also kept in the local `.env` for the dashboard. They are never sent to the browser.

| Variable | Purpose |
|---|---|
| `INTEGRATIONS_MODE` | `live` uses the real webhooks and the live Stripe key. Anything else, including unset, is **test mode**. |
| `MENU_WEBHOOK_URL` / `ORDERING_WEBHOOK_URL` | Live workflow endpoints (https). |
| `MENU_WEBHOOK_URL_TEST` / `ORDERING_WEBHOOK_URL_TEST` | Optional test-mode endpoints. They default to the built-in mocks `/api/mock/menu` and `/api/mock/ordering`. |
| `MENU_WEBHOOK_SECRET` / `ORDERING_WEBHOOK_SECRET` | Shared HMAC secrets, one per workflow, used in both directions. |
| `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` | Live Stripe. Used only when `INTEGRATIONS_MODE=live`. |
| `STRIPE_TEST_SECRET_KEY` + `STRIPE_TEST_WEBHOOK_SECRET` | Stripe test mode. Used in test mode. |
| `ENTREE_MARKUP` | Dollars added per entrée unit. Default `2`. |
| `PLACEMENT_TIMEOUT_MIN` | Minutes to wait for a restaurant result before an order is flagged for review. Default `10`. |
| `PICKUP_LEAD_MIN` | The pickup time sent to the restaurant is the lobby drop time minus this many minutes. Default `25`. |

Customer payments switch on only when the Stripe key matches the mode **and** an ordering workflow is configured. A live card is therefore never charged for an order that no restaurant will receive. Until then, kiosks show "Simulate Payment".

## Signatures (both directions)

Every request uses the same signature scheme. That covers requests from the board to a workflow, and callbacks from a workflow to the board.

The signature header looks like this:

```
X-Lobby-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw request body>")>
```

- **Board → workflow:** each workflow must verify the header on every request it receives.
- **Workflow → board:** the board rejects a callback with `401` if its signature is wrong, or if `t` is more than 5 minutes off.
- **Secrets:** use the menu secret for menu requests and the ordering secret for order requests.

Card details never appear in any payload.

---

## 1. Menu creation webhook

An admin triggers it from the dashboard: **Restaurants & orders → Add restaurant** or **Refresh menu**.

**Ordering URL:** this must be the restaurant's own ordering site. Delivery-marketplace URLs (Uber Eats, DoorDash, Grubhub and similar) are rejected, because their terms forbid automated ordering.

### Request: `POST MENU_WEBHOOK_URL`

```json
{
  "type": "menu.create",
  "version": 1,
  "request_id": "6c1f…uuid",
  "test_mode": true,
  "restaurant": { "id": 3, "name": "Falafel House", "address": "12 Main St" },
  "ordering_url": "https://order.falafelhouse.com/",
  "kiosk_locations": [{ "id": 1, "name": "Main lobby", "address": null, "timezone": "America/Los_Angeles" }],
  "callback_url": "https://orderingboard.vercel.app/api/menu-callback"
}
```

The request also carries an `Idempotency-Key` header set to `request_id`. The board waits up to 110 seconds.

### Response: one of three

1. **Synchronous:** `200 {"status":"ok","menu":{…}}`. The board publishes the menu immediately.
2. **Asynchronous:** `202 {"status":"accepted"}`. The workflow then sends a signed `POST callback_url` with:
   ```json
   {"type":"menu.result","request_id":"<same>","restaurant_id":3,"status":"ok","menu":{…}}
   ```
   or, if it failed:
   ```json
   {"status":"error","error":"why"}
   ```
   - A callback whose `request_id` doesn't match the latest refresh returns `409` and is ignored.
   - A refresh with no callback within 15 minutes becomes an error.
3. **Error:** `{"status":"error","error":"…"}` or any non-2xx response.

### Menu object

```json
{
  "currency": "USD",
  "restaurant": { "cuisine": "Mediterranean", "description": "…", "image_url": "https://…" },
  "categories": [
    {
      "name": "Mains",
      "items": [
        {
          "id": "plate-12",
          "name": "Chicken Plate",
          "description": "…",
          "base_price": 14.50,
          "kind": "entree",
          "available": true,
          "image_url": "https://…",
          "modifier_groups": [
            {
              "name": "Sauce", "required": true, "max_select": 1,
              "options": [ { "name": "Garlic", "price": 0, "available": true } ]
            }
          ]
        }
      ]
    }
  ]
}
```

Field rules:

- **`base_price`** is the restaurant's own price, in dollars, with at most 2 decimal places.
- **`kind`** is one of `entree`, `side`, `drink`, `dessert` or `other`. Only `entree` items get the kiosk markup.
- **`id`** is required and must be unique. It is sent back to the ordering workflow as `item_id`.

### Validation

A menu is published only if every rule passes. Otherwise the error is shown in the dashboard and **the last valid menu stays live**.

- `currency` is `USD`.
- 1–40 categories and at most 400 items.
- Names are present and of reasonable length.
- Prices are valid: items 0–500, options 0–100.
- `kind` is a valid value.
- `available` is a boolean.
- Image URLs use https.
- At most 15 modifier groups per item and 1–40 options per group.
- `max_select` is between 1 and the number of options.
- A required group has at least one available option.
- At least one item is available.

What happens to unavailable items and options:

- Unavailable items are hidden on the kiosk.
- Unavailable options are left out.
- Categories with no available items are dropped.

### Menu versions and open carts

Each published menu gets a version hash. A cart records the version it was built from.

If the menu changes before payment, checkout returns `409` and the phone asks the customer to rebuild the cart. Kiosks never swap a menu while a cart is open.

---

## 2. Pricing

Item prices on the kiosk, phone and Stripe page are **exactly the restaurant's prices**, options included.

The service fee is **whichever is greater**:

- `ENTREE_MARKUP` (default $2) × the number of entrées, or
- `SERVICE_FEE_PCT` (default 10%) × the order subtotal.

It's shown together with sales tax as **Taxes & Fees**:

| Line | Amount |
|---|---|
| Subtotal | the restaurant's prices |
| Taxes & Fees | sales tax on the subtotal, plus the greater of $2 × entrées or 10% of the subtotal |
| Delivery | $0, or the ASAP fee |
| Total | the sum of the lines above |

### Which items are entrées

Only entrées carry the fee. Items are classified in this order:

1. **Fees and utensils** (bags, utensils, napkins, packaging) are never entrées.
2. **Drinks:** by category, by drink name, or by an unmistakable description (% ABV, junmai and similar).
3. **Desserts:** by category or dessert name.
4. **Sides and appetizers:** by the restaurant's own category (Appetizers, Apps, Sides, Extras, Soup, Naan…). Side words like rice, chips or fries count only when the item isn't clearly a dish.
5. **Small add-ons:** very cheap items in a mixed category, under $6 and under 40% of the restaurant's typical price.
6. **Everything else is an entrée.**

### What's stored on each order

- `subtotal` and `restaurant_subtotal`: the restaurant's prices, which are equal;
- `tax`: sales tax;
- `markup_total`: the service fee;
- `total`: what the customer pays;
- `restaurant_expected_total`: the restaurant's prices plus estimated tax.

The restaurant workflow and staff always see the restaurant's prices.

---

## 3. Order placement webhook

### Flow

1. The customer pays on their phone. Stripe Checkout only **authorizes** the card (`capture_method=manual`).
2. Stripe sends `checkout.session.completed` to `/api/stripe-webhook`. The signature is verified.
3. The board then retrieves the PaymentIntent and checks three things:
   - its status is `requires_capture`;
   - its metadata names this order;
   - the authorized amount equals the order total.
4. The order moves `pending → authorized` exactly once. It is a conditional update, so Stripe retries cannot place it twice.
5. The board sends the placement webhook and the order becomes `placing`.
6. A signed result callback arrives:
   - **confirmed and verified** → `capturing` → the card is captured → `confirmed` → the order is added to the courier batch for its drop;
   - **failed** → `releasing` → the authorization is cancelled → `canceled`. The customer is not charged.
7. Anything unclear goes to `review`, and **nothing is retried automatically**:
   - no answer, a non-2xx response, or `accepted` not `true`;
   - no result within `PLACEMENT_TIMEOUT_MIN` minutes;
   - a missing confirmation number;
   - the restaurant charged more than expected plus the larger of $1 or 5%;
   - the capture failed.

   In the dashboard a person can do one of three things:
   - **Retry placement**: same kiosk order ID and `attempt` + 1;
   - **Confirm manually** with the restaurant's confirmation number, which captures the payment;
   - **Release card hold**.

**What the customer sees:** customer screens show "Placing your order…" until the status is `confirmed`. Being accepted by the webhook is never shown as success.

### Request: `POST ORDERING_WEBHOOK_URL`

Headers:

- `Idempotency-Key: <kiosk_order_id>`
- `X-Lobby-Signature: …`

```json
{
  "type": "order.place",
  "version": 1,
  "kiosk_order_id": "LD-3F9A1C",
  "attempt": 1,
  "test_mode": false,
  "callback_url": "https://orderingboard.vercel.app/api/ordering-callback",
  "restaurant": { "id": 0, "name": "Chaat Corner", "address": "320 3rd Street", "ordering_url": "https://…" },
  "fulfillment": {
    "type": "pickup",
    "pickup_at": "2026-12-03T02:05:00.000Z",
    "timezone": "America/Los_Angeles",
    "pickup_name": "Lobby LD-3F9A1C"
  },
  "items": [
    {
      "item_id": "0:1",
      "name": "Butter Chicken",
      "quantity": 2,
      "base_unit_price": 16.49,
      "modifiers": [ { "group": "Spice level", "option": "Mild", "base_price": 0 } ]
    }
  ],
  "expected": { "currency": "USD", "subtotal": 32.98, "total": 35.82 },
  "payment": { "method": "company_approved_method" }
}
```

Field notes:

- **`pickup_at`:** `null` means as soon as possible.
- **`picked_up_by`:** `courier` for lobby-drop orders, `customer` for pickup-only locations. A pickup-only location lets customers order any time; its orders are ASAP, use the name `Lobby <order code>`, and are not added to a courier batch.
- **`base_unit_price`:** this includes the item only. Modifier prices are listed separately in `modifiers`.
- **`expected.total`:** this is the base subtotal plus estimated tax. The restaurant computes the real tax.
- **Idempotency:** the ordering workflow **must** treat `kiosk_order_id` as an idempotency key and never place the same kiosk order twice, even on a retry. If the order was already placed, it should report the existing result again.

### Response

`202 {"accepted": true, "placement_id": "abc123"}` means only that the request was received. It is not a confirmation. Anything else, or no answer within 20 seconds, puts the order into review.

### Result callback: `POST /api/ordering-callback` (signed)

When the restaurant confirms:

```json
{
  "type": "order.result",
  "kiosk_order_id": "LD-3F9A1C",
  "placement_id": "abc123",
  "status": "confirmed",
  "restaurant_confirmation": {
    "confirmation_number": "A-1042",
    "restaurant_order_id": "998877",
    "pickup_at": "2026-12-03T02:05:00Z",
    "subtotal": 32.98,
    "total_charged": 35.82
  }
}
```

When the restaurant rejects the order:

```json
{
  "type": "order.result",
  "kiosk_order_id": "LD-3F9A1C",
  "placement_id": "abc123",
  "status": "failed",
  "failure": { "code": "item_unavailable", "message": "Out of butter chicken", "retryable": false }
}
```

Only send `failed` when it is certain that **no** order exists at the restaurant, because it releases the customer's card hold.

Responses from the board:

| Response | Meaning |
|---|---|
| `200` | Processed. Duplicate callbacks return `{"duplicate":true}`. |
| `401` | Bad signature. |
| `404` | Unknown order. |
| `409` | The `placement_id` doesn't match the order. |

---

## 4. Agent steps (audit trail)

Both workflows must report **every link they open and every step they take**. The dashboard's **Agent audit** tab shows them.

For an order, the board rebuilds a cart from the agent's own steps and compares it line by line with what the customer chose on the touch screen. A confirmed order is only charged when they match exactly and a `submit_order` step was reported. Otherwise the order goes to review, even if the restaurant confirmed it.

### Sending steps

Send steps to the run's `callback_url`, signed as usual. There are two ways, and you can mix them:

- **Stream them while working:**
  ```json
  {"type":"agent.steps","kiosk_order_id":"LD-3F9A1C","attempt":1,"steps":[…]}
  ```
  For a menu run, use `request_id` and `restaurant_id` instead of `kiosk_order_id` and `attempt`.
- **Attach them to the final message:** add `"steps":[…]` to `order.result`, to `menu.result`, or to the synchronous menu response.

Each delivery can carry up to 500 steps. A re-delivered step, with the same run, attempt and `seq`, is stored once and otherwise ignored.

### Step object

```json
{
  "seq": 4,
  "ts": "2026-12-03T01:40:12.512Z",
  "action": "select_modifier",
  "url": "https://order.restaurant.com/item/123",
  "target": "option: Mild",
  "item_id": "0:1",
  "item_name": "Butter Chicken",
  "modifier": { "group": "Spice level", "option": "Mild" },
  "quantity": 2,
  "result": "ok",
  "screenshot_url": "https://…",
  "detail": {}
}
```

- **`seq`** is required. Use 1, 2, 3, … per attempt with no gaps; gaps are flagged.
- **`action`** must be one of: `navigate`, `fetch`, `click`, `type`, `select_item`, `select_modifier`, `set_quantity`, `add_to_cart`, `remove_from_cart`, `view_cart`, `checkout`, `set_pickup_time`, `submit_payment`, `submit_order`, `read_confirmation`, `extract_menu`, `screenshot`, `wait`, `error`, `other`.
- **Any step that opens a page must include its `url`.**

### How the cart is rebuilt from the steps

- `select_item` starts a line.
- `select_modifier` and `set_quantity` change that line.
- `add_to_cart` puts the line in the cart. Its quantity is the `set_quantity` value, or `quantity` on the `add_to_cart` step, or 1.
- `remove_from_cart` takes the latest matching line out.

Lines are matched to the customer's cart by `item_id`, falling back to the item name. They must have the same quantity and the same modifier set, using the group and option names from the placement request. A different option, a different quantity, a missing item or an extra item is a mismatch.

### Warnings

These are shown in the dashboard but don't block the charge:

- a link outside the restaurant's ordering site (allow extra hosts, such as a payment provider, with `AGENT_ALLOWED_HOSTS=host1,host2`);
- steps that reported an error;
- an item selected but never added;
- gaps in `seq`;
- the **same cart taking a different path** than an earlier order at the same restaurant.

The path fingerprint is a hash of the agent's decisions with URLs and times left out. Identical carts should always produce the same fingerprint.

### What the kiosk records

On the kiosk side, the board records a snapshot of the cart every time it changes (`cart_change`) and when the QR code is shown (`cart_final`). The audit also checks that the cart on screen at checkout equals the order sent to the agent.

---

## 5. Restaurant discovery (radius search that auto-populates)

Run it from the dashboard: **Restaurants & orders → Find nearby restaurants**. You set three things:

- **Radius:** any value from 0.05 to 5 miles.
- **What to add:** *all* restaurants with online ordering, the *closest N*, or *only list them*.
- **Show on kiosk (optional):** put each restaurant on the location's kiosk once its menu reads cleanly.

The job runs in the background on this computer and shows its progress. It works in four steps.

1. **Find restaurants on the map.**
   - The location's address is geocoded and cached.
   - The job finds every restaurant within the radius that lists a website: OpenStreetMap through Overpass, or Google Places when `GOOGLE_PLACES_API_KEY` is set.
   - OpenStreetMap only knows restaurants that have a website tag. Google Places finds many more.
2. **Check each website for online ordering.** It must be on the restaurant's own site or its own ordering provider.
   - Delivery marketplaces are never used.
   - Gift-card, catering, jobs, reservation and loyalty links are ignored.
3. **Add each restaurant with its information.**
   - Cuisine, phone and opening hours come from the map.
   - The real street address comes from the restaurant's own pages.
   - Distance is worked out from the location.
   - A restaurant that's already known is linked to its existing entry, not duplicated.
4. **Read the menu with options** (the built-in reader, section 6).
   - A menu whose ordering page belongs to **another branch** is rejected; the page's address must be within about 1 mile of the restaurant.
   - Sites behind a bot check are reported and left alone. Many Toast-hosted pages are like this.
   - With "show on kiosk", only menus read cleanly are added to the kiosk.

Every URL fetched is logged under **Agent audit**.

---

## 6. Built-in menu reader and rate limits

When `MENU_WEBHOOK_URL` is not set, **Refresh menu** in the dashboard runs the built-in reader (`api/_menureader.js`) on this computer, in headless Chrome. It builds the menu from two sources:

- **The restaurant's ordering page** gives categories, items, prices, descriptions, photos and sold-out items.
  - The reader scrolls the whole page.
  - It checks embedded ordering frames.
  - It follows one "Order" link if the saved page is only a landing page.
- **The company website's menu page** fills in missing descriptions.

What the reader leaves out or refuses to do:

- **Catering and bulk items are skipped:** trays, bundles, lunch bags, and anything that "feeds 10+".
- **Item options aren't read yet**, so the restaurant's defaults apply.
- **It never signs in, adds to a bag or submits anything.**
- **It never works around bot checks.** A site that shows one, such as Cloudflare's "verify you are human", is reported and left alone.

### Rate-limit guards

These are built in:

| Guard | Default | Setting |
|---|---|---|
| Spacing between requests to the same host | 1.5 s; 1.1 s for OpenStreetMap services, per their usage policy | `POLITE_GAP_MS` |
| Host returns HTTP 429/503 | Back off for the `Retry-After` time, or 15 minutes | |
| Host shows a bot check | Back off for 15 minutes; no retries | |
| Headless browsers at once | 1 (reads are queued) | |
| Minimum time between menu refreshes for one restaurant | 5 min | `MENU_REFRESH_COOLDOWN_MIN` |
| Minimum time between restaurant searches for one location | 10 min | `DISCOVERY_COOLDOWN_MIN` |
| Geocoding | Cached on the location until its address changes | |

### Keeping clear of rate limits in day-to-day use

- **Refresh menus about once a day,** outside meal rushes. Menus rarely change faster than that.
- **Restaurant discovery is occasional.** Run it when setting up a location, not on a schedule.
- **Prefer an official feed when one exists.** If a restaurant or its ordering provider offers a menu feed or partner API, put it behind `MENU_WEBHOOK_URL`; that beats reading pages.
- **Set a Google Places key** (`GOOGLE_PLACES_API_KEY`) if you search many locations. The free OpenStreetMap servers are shared and are sometimes busy.
- **Kiosks don't add load.** They talk only to our own API: one config check per minute per kiosk, and menus are served from our database. Restaurant sites never see kiosk traffic.

---

## Test mode hints (built-in mocks)

Menu mock: these strings in the ordering URL change its behavior.

| Ordering URL contains | Behavior |
|---|---|
| `mock-fail` | Returns HTTP 500. |
| `mock-invalid` | Returns a malformed menu. |
| `mock-async` | Returns 202, then sends a signed callback. |

Without these, restaurants 0–2 return their built-in menus and new restaurants return a sample menu.

Ordering mock: these strings in the delivery instructions change its behavior.

| Delivery instructions contain | Behavior |
|---|---|
| `mock:fail` | The restaurant rejects the order. |
| `mock:timeout` | No result arrives. |
| `mock:unclear` | Returns HTTP 500. |
| `mock:overcharge` | The restaurant total is 50% higher than expected. |
| `mock:drift` | The agent picks a different option than the customer did, so the order goes to review. |
| `mock:nosteps` | The agent reports no steps, so the order goes to review. |
| `mock:offsite` | The agent visits an off-site link, which shows as a warning. |

Without these, the order is confirmed.

`npm run test:webhooks` runs all of these paths end to end against the database, with Stripe stubbed. It deletes its test rows afterwards.

## Stripe key permissions

A restricted live key (`rk_live_…`) needs these permissions:

- **Checkout Sessions: write**
- **PaymentIntents: write** (to read, capture and cancel authorizations)
- **Webhook Endpoints: write**, needed only for `npm run stripe:setup`

The webhook endpoint needs these events:

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `checkout.session.async_payment_failed`
- `checkout.session.expired`
- `charge.refunded`
- `payment_intent.canceled`

Card authorizations expire after about 7 days, so resolve review items promptly.

---

## 7. Manual ordering (`ORDERING_METHOD=manual`)

Use this until an ordering workflow places orders automatically. It needs `INTEGRATIONS_MODE=live`, the live Stripe key and webhook secret, and `ORDERING_METHOD=manual` on Vercel and in the local `.env`.

How an order moves:

1. **The customer pays on their phone.** The card is only authorized.
2. **Stripe confirms the authorization.** The order moves to `to_place`, exactly once even if Stripe repeats the event.
3. **The order appears for staff.** It shows under **Restaurants & orders → Orders to place**, with a sound alert, a desktop notification and a tab badge. The entry includes:
   - the restaurant's ordering link;
   - the pickup name (`Lobby <order code>`);
   - each item with its options and restaurant prices;
   - the total the restaurant should charge.
4. **Staff place the order** on the restaurant's site with that pickup name, ASAP, then click **✓ Placed** and enter the restaurant's confirmation number and total. The card is captured.
5. **If the restaurant can't take the order,** staff click **✗ Restaurant can't take it.** The hold is released and the customer pays nothing.

The customer's phone shows "Placing your order…" until step 4, then the confirmation. Orders still waiting after 10 minutes turn red. Card holds expire after about 7 days.

The Stripe key needs **PaymentIntents: write** to capture and release. This was verified with a never-confirmed $0.50 intent that was then canceled.

---

## 8. Automatic restaurant onboarding

You never need to ask for a restaurant's ordering flow to be added. It happens automatically.

- **Adding a restaurant** (dashboard **+ Add restaurant**, with either its website or its ordering page, or a restaurant search) reads straight away:
  - its menu, prices, photos, real address and distance;
  - every customization: removable pre-selected ingredients, choose N / up to N rules, and add-on prices measured from the site's own total;
  - its logo and its brand color and typeface.
- **A website alone is enough.** The restaurant's online-ordering page is found automatically.
- **Changing** a restaurant's ordering link or website re-reads it.
- **Every morning** at `AUTO_REFRESH_HOUR` (default 5 AM, local to the computer running the dashboard), all restaurants shown on an active kiosk are re-read. Never-read or stale menus are read as soon as they're noticed. A site whose read failed isn't retried for 24 hours.
- **On the kiosk,** each restaurant's screens take on its brand color, with readable text chosen automatically. Its typeface is used only when it's openly licensed on Google Fonts. Ordering-platform default colors (such as Square's blue) are ignored.

The dashboard must be running on this computer for this to work.

## 9. Only restaurants the ordering agent can order from

Orders are never placed by hand. A restaurant takes orders on a live kiosk only if the ordering agent has passed a
**checkout test** there (`restaurants.agent_ready`).

**The test** (`testCheckout` in `api/_menureader.js`, run through `api/_agentcheck.js`) is a dry run. It never pays
and never places an order. It:
1. opens the restaurant's ordering page and starts a pickup order;
2. adds one item, choosing any required options;
3. opens the bag and goes to checkout as a guest;
4. fills test contact details if asked (`Kiosk Test`, `kiosk.test@example.com`, `415-555-0100`; never a real person's);
5. stops as soon as card entry is visible.

It never types card details, never presses a pay or place-order button, and stops at any bot check. Bot checks are
never worked around. Each step is stored in the audit trail (`run_kind = 'checkout_test'`).

| Result code | Meaning |
|---|---|
| `ok` | Guest checkout reaches card entry: the agent can order here |
| `bot_check` | A bot check on the page or at checkout (e.g. Cloudflare on Toast and Popmenu) |
| `account_required` | Checkout requires signing in |
| `verification_code` | Checkout asks for a code sent by text or email |
| `pay_at_store_only` | Only pay-at-the-restaurant is offered |
| `add_failed`, `no_checkout`, `no_items`, `no_card_entry`, `embedded`, `error` | The test could not finish (often a limit of the test, not of the site) |

**Where it applies**
- **Discovery** puts a restaurant on a kiosk only if its menu reads cleanly **and** the checkout test passes.
- **Live kiosks** (`/api/config`) list only `agent_ready` restaurants, and live checkout refuses any other restaurant before the card is touched.
- **Weekly re-test:** the dashboard re-tests kiosk restaurants every `AGENT_RETEST_DAYS` (7) days, because sites change.
- **Manual re-test:** "Test checkout" re-runs a restaurant at any time.
- **One restaurant from the command line:** `node --env-file=.env scripts/checkout-test.mjs <ordering-url>`.
