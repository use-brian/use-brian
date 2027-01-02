// Package shopify implements fixed Shopify Admin GraphQL operations.
package shopify

import (
	"fmt"
	"strings"

	"use-brian-v2/backend/tools"
)

// ID is the provider identifier in the workflow catalog.
const ID = "shopify"

type operation struct {
	name, description  string
	required, optional string
	root, document     string
	pageLimit          int
	// Only mutations have a payload field. Queries return the root directly.
	payload string
}

const productFields = `id title handle status vendor productType tags totalInventory updatedAt
 priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }`
const orderFields = `id name createdAt displayFinancialStatus displayFulfillmentStatus
 totalPriceSet { shopMoney { amount currencyCode } }`
const customerFields = `id displayName defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber }
 numberOfOrders amountSpent { amount currencyCode } tags createdAt`
const draftFields = `id name status createdAt updatedAt totalPriceSet { shopMoney { amount currencyCode } }`
const codeFields = `title status summary asyncUsageCount startsAt endsAt codes(first: 5) { nodes { code } pageInfo { hasNextPage } }`

// The only document fragments are constants from the catalog, never request values.
func list(name, description, root, fields string) operation {
	op := operation{name: name, description: description, root: root, optional: "query cursor", pageLimit: 50}
	sort := ""
	switch root {
	case "customers":
		op.required = "query"
		op.optional = "cursor"
	case "orders":
		sort = ", sortKey: CREATED_AT, reverse: true"
	case "productVariants":
		op.optional = "productId sku cursor"
		op.pageLimit = 20
	}
	op.document = `query ` + name + `($first: Int!, $cursor: String, $query: String) {
 ` + root + `(first: $first, after: $cursor, query: $query` + sort + `) {
 nodes { ` + fields + ` } pageInfo { hasNextPage endCursor }
 } }`
	return op
}

var operations = []operation{
	{
		name:        "shopifyGetShop",
		description: "Get shop identity, domains, plan, currency and timezone.",
		root:        "shop",
		document:    `query ShopInfo { shop { id name myshopifyDomain primaryDomain { host } currencyCode ianaTimezone plan { displayName } } }`,
	},
	list("shopifyListProducts", "Search products with inventory, tags and price ranges.", "products", productFields),
	{
		name:        "shopifyGetProduct",
		description: "Get a product and its first 50 variants with SKUs, prices and inventory.",
		root:        "product", required: "productId",
		document: `query GetProduct($productId: ID!) { product(id: $productId) { ` + productFields + `
 description variants(first: 50) { nodes { id title sku price inventoryQuantity availableForSale } pageInfo { hasNextPage } } } }`,
	},
	list("shopifyListCollections", "Search collections with handles and product counts.", "collections", `id title handle updatedAt productsCount { count precision }`),
	list("shopifyListOrders", "Search orders newest first by creation time, with payment and fulfillment status and totals.", "orders", orderFields),
	{
		name:        "shopifyGetOrder",
		description: "Get order totals, customer, tags and the first 50 line items.",
		root:        "order", required: "orderId",
		document: `query GetOrder($orderId: ID!) { order(id: $orderId) { ` + orderFields + `
 cancelledAt closedAt tags customer { id displayName }
 lineItems(first: 50) { nodes { id title variantTitle quantity sku } pageInfo { hasNextPage } } } }`,
	},
	list("shopifyListDraftOrders", "Search draft orders with status and totals.", "draftOrders", draftFields),
	list("shopifySearchCustomers", "Find customers by email, name, phone or tag, with spend and order counts.", "customers", customerFields),
	{
		name:        "shopifyGetCustomer",
		description: "Get customer contact details, tags, spend and order count.",
		root:        "customer", required: "customerId",
		document: `query GetCustomer($customerId: ID!) { customer(id: $customerId) { ` + customerFields + ` } }`,
	},
	list("shopifyGetInventoryLevels", "List variant inventory and available quantities at the first 10 locations per variant.", "productVariants", `id title sku inventoryQuantity product { id title }
 inventoryItem { id tracked inventoryLevels(first: 10) { nodes { location { id name } quantities(names:["available"]) { name quantity } } pageInfo { hasNextPage } } }`),
	list("shopifyListDiscounts", "Search discounts by code or status. Includes up to five codes for common discount types.", "discountNodes", `id discount { __typename
 ... on DiscountCodeBasic { `+codeFields+` usageLimit }
 ... on DiscountCodeFreeShipping { `+codeFields+` }
 ... on DiscountCodeBxgy { `+codeFields+` }
 ... on DiscountAutomaticBasic { title status startsAt endsAt }
 ... on DiscountAutomaticFreeShipping { title status startsAt endsAt }
 ... on DiscountAutomaticBxgy { title status startsAt endsAt } }`),
	{
		name:        "shopifySalesReport",
		description: "Sum original order totals for up to 100 newest matching orders (including unpaid and cancelled unless filtered); not net sales.", optional: "since until query",
		root: "orders",
		document: `query SalesReport($query: String) {
 orders(first: 100, query: $query, sortKey: CREATED_AT, reverse: true) {
 nodes { totalPriceSet { shopMoney { amount currencyCode } } } pageInfo { hasNextPage }
 } }`,
	},
	{
		name:        "shopifyUpdateProduct",
		description: "Write: update at least one product field. Supplied tags replace all existing tags.", required: "productId", optional: "title description tags status",
		root: "productUpdate", payload: "product",
		document: `mutation UpdateProduct($product: ProductUpdateInput!) {
 productUpdate(product: $product) { product { id title status tags updatedAt } userErrors { field } } }`,
	},
	{
		name:        "shopifyCreateProduct",
		description: "Write: create a draft product without publishing it.", required: "title", optional: "description tags",
		root: "productCreate", payload: "product",
		document: `mutation CreateProduct($product: ProductCreateInput!) {
 productCreate(product: $product) { product { id title status tags } userErrors { field } } }`,
	},
	{
		name:        "shopifyCreateDraftOrder",
		description: "Write: create an uninvoiced draft order from existing variants. Does not submit or charge it.", required: "lineItems", optional: "customerId email note tags",
		root: "draftOrderCreate", payload: "draftOrder",
		document: `mutation CreateDraftOrder($input: DraftOrderInput!) {
 draftOrderCreate(input: $input) { draftOrder { ` + draftFields + ` } userErrors { field } } }`,
	},
	{
		name:        "shopifyAddTags",
		description: "Write: append tags to a product, customer or order without replacing current tags.", required: "resource resourceId tags",
		root: "tagsAdd", payload: "node",
		document: `mutation AddTags($id: ID!, $tags: [String!]!) {
 tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field } } }`,
	},
}

var fields = map[string]tools.Field{
	"query":        {Type: "string", Description: "Shopify search expression, not GraphQL."},
	"cursor":       {Type: "string", Description: "Previous page's nonempty endCursor."},
	"productId":    {Type: "string", Description: "Product numeric ID or Shopify GID."},
	"orderId":      {Type: "string", Description: "Order numeric ID or Shopify GID, not the order number."},
	"customerId":   {Type: "string", Description: "Customer numeric ID or Shopify GID."},
	"sku":          {Type: "string", Description: "Variant SKU search value."},
	"resource":     {Type: "string", Description: "product, customer or order."},
	"resourceId":   {Type: "string", Description: "Numeric ID or Shopify GID matching resource."},
	"since":        {Type: "string", Description: "Inclusive start date YYYY-MM-DD (UTC)."},
	"until":        {Type: "string", Description: "Inclusive end date YYYY-MM-DD (UTC)."},
	"title":        {Type: "string", Description: "Product title."},
	"description":  {Type: "string", Description: "Product description HTML."},
	"status":       {Type: "string", Description: "ACTIVE, DRAFT or ARCHIVED."},
	"tags":         {Type: "array", Description: "1–50 nonempty tag strings."},
	"lineItems":    {Type: "array", Description: "1–50 objects with variantId (numeric string or GID) and quantity (integer 1–10000)."},
	"note":         {Type: "string", Description: "Internal draft order note."},
	"email":        {Type: "string", Description: "Contact email for the draft order."},
	"items":        {Type: "array", Description: "Matching Shopify records, in page order."},
	"hasNextPage":  {Type: "boolean", Description: "More records available."},
	"endCursor":    {Type: "string", Description: "Pagination cursor; empty for no results."},
	"ordersCount":  {Type: "integer", Description: "Number of orders included."},
	"revenue":      {Type: "string", Description: "Sum of original order totals as a decimal string."},
	"currencyCode": {Type: "string", Description: "Shop currency; empty when no orders matched."},
	"truncated":    {Type: "boolean", Description: "More matching orders exist; narrow the range."},
}

func spec(names, desc string) tools.DataSpec {
	s := tools.DataSpec{Description: desc, Fields: map[string]tools.Field{}}
	for _, key := range strings.Fields(names) {
		s.Fields[key] = fields[key]
	}
	return s
}

func (op operation) info() tools.Info {
	in := spec(op.required+" "+op.optional, op.description)
	key := op.root
	categories := []tools.Category{tools.DataRetrieval, "commerce"}
	if op.payload != "" {
		key = op.payload
		categories = []tools.Category{"commerce", "shopify_write"}
	}
	if key == "customers" || key == "customer" {
		categories = append(categories, tools.Contacts)
	}
	out := tools.DataSpec{Description: "Shopify result.", Fields: map[string]tools.Field{key: {Type: "object", Description: "Shopify " + key + " record including its global ID."}}}
	if op.pageLimit > 0 {
		out = spec("items hasNextPage endCursor", op.description)
		in.Fields["first"] = tools.Field{Type: "integer", Description: fmt.Sprintf("Page size, 1–%d (default 10).", op.pageLimit)}
	} else if op.name == "shopifySalesReport" {
		out = spec("ordersCount revenue currencyCode truncated", op.description)
	}
	return tools.Info{
		Provider: ID, Name: op.name, Type: tools.MCP,
		Description: op.description, Categories: categories,
		RequiredInputs: strings.Fields(op.required), InputSpec: in, OutputSpec: out,
	}
}

// Tools returns a fresh catalog; caller edits cannot affect execution.
func Tools() []tools.Info {
	result := make([]tools.Info, 0, len(operations))
	for _, op := range operations {
		result = append(result, op.info())
	}
	return result
}
