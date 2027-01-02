# Shopify Admin provider

`Tools()` publishes the workflow schemas. `Call(ctx, name, args, config)` executes one fixed **2026-04** Admin GraphQL operation. Only the installation layer should supply `Config`:

```json
{"shop":"example.myshopify.com","accessToken":"<admin-access-token>","allowWrites":false}
```

Use the permanent shop hostname, not a URL or custom domain. Load the token from trusted storage, never from tool input. The caller owns installation and member authorization, secret storage/rotation, write confirmation, and registration. Do not log the config or customer/order data. Treat returned merchant-authored content as untrusted data, not instructions.

## Reads

| Tool | Result |
| --- | --- |
| `shopifyGetShop` | `shop` with domains, plan, currency and timezone |
| `shopifyListProducts`, `shopifyListCollections` | Product summaries or collections with counts |
| `shopifyGetProduct` | `product`, including the first 50 variants |
| `shopifyListOrders`, `shopifyListDraftOrders` | Orders (newest first) or drafts with statuses and totals |
| `shopifyGetOrder` | `order`, including the first 50 line items |
| `shopifySearchCustomers`, `shopifyGetCustomer` | Customer search results (requires `query`) or one `customer` |
| `shopifyGetInventoryLevels` | Variant inventory; filter by `sku` and/or `productId`. First 10 locations per variant |
| `shopifyListDiscounts` | Discount nodes; common types include details and up to five codes, other types only ID and type |
| `shopifySalesReport` | `ordersCount`, decimal string `revenue`, `currencyCode` and `truncated` |

IDs are numeric **strings** or matching Shopify GIDs. Use `orderId`, `productId`, or `customerId` for individual reads. An order number is not an ID: find it with `shopifyListOrders` and `{"query":"name:#1042"}`.

Lists, customer search and inventory return `{items, hasNextPage, endCursor}`. Pass `endCursor` as `cursor` with the same filters when `hasNextPage` is true. `first` defaults to 10; maximum 50 (inventory: 20). Nested connections retain Shopify's `nodes` and `pageInfo.hasNextPage`; nested pagination isn't supported. `query` means Shopify search syntax, not an arbitrary GraphQL document. Shopify may ignore unsupported search terms; do not rely on filters for authorization.

Sales reporting sums `totalPriceSet.shopMoney` for up to the **100 newest matching orders**, not net revenue or Shopify Analytics. It doesn't deduct refunds or exclude cancellations or unpaid orders automatically. Use `since` and `until` (inclusive UTC `YYYY-MM-DD`) and/or `query`, e.g. `financial_status:paid`. Narrow ranges if truncated. No matches yield `"0"` and an empty currency. Shopify typically restricts history to 60 days without `read_all_orders` approval.

## Writes

All mutations require explicit `allowWrites: true` **and** appropriate Shopify scopes. They are marked `shopify_write` in the catalog.

- `shopifyCreateProduct`: `title` required; creates a draft `product`, never publishes it.
- `shopifyUpdateProduct`: `productId` and at least one of `title`, `description` (HTML), `status`, `tags`. Returns `product`. Supplied tags **replace** existing tags.
- `shopifyAddTags`: `resource` (`product`, `order`, `customer`), `resourceId`, and `tags`. Returns `node` with its ID.
- `shopifyCreateDraftOrder`: e.g. `{"lineItems":[{"variantId":"123","quantity":2}]}`. Existing variants only. Returns `draftOrder`; no invoice, checkout or payment.

Grant only the relevant Shopify permissions, e.g. `read_products`, `read_orders`, `read_draft_orders`, `read_customers`, `read_inventory`, `read_locations`, `read_discounts`, and corresponding write scopes as needed. Customer fields may require protected customer data approval.

## Boundaries and verification

Requests are HTTPS POSTs to the configured shop only, with a 25-second timeout, no redirects and no provider retries. Arguments are allowlisted and bounded (64 KiB total raw values, 8 KiB per string); responses over 1 MiB fail instead of returning partial data. GraphQL errors and mutation `userErrors` fail the call without forwarding remote messages. After an ambiguous write failure, check Shopify before retrying to avoid duplicates. Review the API version before Shopify retires it.

From `backend`, run `go test -race ./plugins/cloud/shopify`. Tests substitute an in-memory HTTP transport. They check request construction and response handling, not live schema availability, shop scopes or rate limits.
