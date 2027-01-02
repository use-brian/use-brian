package shopify

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"use-brian-v2/backend/tools"
)

var testConfig = Config{Shop: "fixture-1.myshopify.com", AccessToken: "shpat_synthetic"}

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Tests use Call itself, serially. No request is allowed to use a real network.
func mock(t *testing.T, f transport) {
	t.Helper()
	original := http.DefaultTransport
	http.DefaultTransport = f
	t.Cleanup(func() { http.DefaultTransport = original })
}
func response(code int, body string) *http.Response {
	return &http.Response{StatusCode: code, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}
}
func args(t *testing.T, raw string) map[string]json.RawMessage {
	t.Helper()
	var a map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &a); err != nil {
		t.Fatal(err)
	}
	return a
}

func TestCatalog(t *testing.T) {
	seen := map[string]bool{}
	for i, tool := range Tools() {
		if tool.Provider != "shopify" || tool.Type != tools.MCP || tool.Description == "" || len(tool.Categories) == 0 || seen[tool.Name] {
			t.Fatalf("bad tool: %+v", tool)
		}
		seen[tool.Name] = true
		for _, spec := range []tools.DataSpec{tool.InputSpec, tool.OutputSpec} {
			if spec.Description == "" {
				t.Fatal(tool.Name)
			}
			for key, field := range spec.Fields {
				if field.Type == "" || field.Description == "" {
					t.Fatalf("incomplete %s.%s", tool.Name, key)
				}
			}
		}
		for _, key := range tool.RequiredInputs {
			if _, ok := tool.InputSpec.Fields[key]; !ok {
				t.Fatal(tool.Name, key)
			}
		}
		op := operations[i]
		if (op.payload != "") != strings.HasPrefix(op.document, "mutation ") {
			t.Fatal("mutation metadata mismatch", op.name)
		}
		tool.InputSpec.Fields["accessToken"] = tools.Field{}
		if _, ok := Tools()[i].InputSpec.Fields["accessToken"]; ok {
			t.Fatal("shared spec")
		}
	}
}

func TestCalls(t *testing.T) {
	tests := []struct{ name, input, variables, root, record string }{
		{"shopifyGetShop", `{}`, `{}`, "shop", "shop"},
		{"shopifyGetProduct", `{"productId":"123"}`, `{"productId":"gid://shopify/Product/123"}`, "product", "product"},
		{"shopifyGetCustomer", `{"customerId":"gid://shopify/Customer/9"}`, `{"customerId":"gid://shopify/Customer/9"}`, "customer", "customer"},
		{"shopifyGetOrder", `{"orderId":"55"}`, `{"orderId":"gid://shopify/Order/55"}`, "order", "order"},
		{"shopifyListProducts", `{"first":12,"cursor":"abc","query":"} mutation Injected {"}`, `{"first":12,"cursor":"abc","query":"} mutation Injected {"}`, "products", ""},
		{"shopifySearchCustomers", `{"query":"tag:vip"}`, `{"first":10,"query":"tag:vip"}`, "customers", ""},
		{"shopifyListCollections", `{}`, `{"first":10}`, "collections", ""},
		{"shopifyListOrders", `{}`, `{"first":10}`, "orders", ""},
		{"shopifyListDraftOrders", `{}`, `{"first":10}`, "draftOrders", ""},
		{"shopifyListDiscounts", `{}`, `{"first":10}`, "discountNodes", ""},
		{"shopifyGetInventoryLevels", `{"sku":"Blue \"XL\"","productId":"123"}`, `{"first":10,"cursor":null,"query":"product_id:123 sku:\"Blue \\\"XL\\\"\""}`, "productVariants", ""},
		{"shopifyCreateProduct", `{"title":"Boot"}`, `{"product":{"title":"Boot","status":"DRAFT"}}`, "productCreate", "product"},
		{"shopifyUpdateProduct", `{"productId":"9","description":"Boot","tags":["winter"]}`, `{"product":{"id":"gid://shopify/Product/9","descriptionHtml":"Boot","tags":["winter"]}}`, "productUpdate", "product"},
		{"shopifyAddTags", `{"resource":"order","resourceId":"9","tags":["gift"]}`, `{"id":"gid://shopify/Order/9","tags":["gift"]}`, "tagsAdd", "node"},
		{"shopifyCreateDraftOrder", `{"customerId":"1","lineItems":[{"variantId":"2","quantity":3}]}`, `{"input":{"purchasingEntity":{"customerId":"gid://shopify/Customer/1"},"lineItems":[{"variantId":"gid://shopify/ProductVariant/2","quantity":3}]}}`, "draftOrderCreate", "draftOrder"},
	}
	if len(tests)+1 != len(Tools()) {
		t.Fatal("update coverage for new tools")
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			write := tc.record != "" && tc.record != tc.root
			mock(t, func(r *http.Request) (*http.Response, error) {
				calls++
				if r.Method != "POST" || r.URL.String() != "https://fixture-1.myshopify.com/admin/api/2026-04/graphql.json" || r.Header.Get("Content-Type") != "application/json" || r.Header.Get("X-Shopify-Access-Token") != testConfig.AccessToken {
					t.Fatal("bad request")
				}
				var req struct {
					Query     string
					Variables map[string]any
				}
				body, err := io.ReadAll(r.Body)
				if err != nil || strings.Contains(string(body), testConfig.AccessToken) || json.Unmarshal(body, &req) != nil {
					t.Fatal("bad body")
				}
				if !strings.Contains(req.Query, tc.root) || strings.Contains(req.Query, "Injected") || strings.HasPrefix(req.Query, "mutation ") != write {
					t.Fatal(req.Query)
				}
				var want map[string]any
				if json.Unmarshal([]byte(tc.variables), &want) != nil || !reflect.DeepEqual(req.Variables, want) {
					t.Fatalf("variables %s, want %s", body, tc.variables)
				}
				data := `{"id":"gid://shopify/Test/1"}`
				if write {
					data = fmt.Sprintf(`{"%s":%s,"userErrors":[]}`, tc.record, data)
				} else if tc.record == "" {
					data = `{"nodes":[` + data + `],"pageInfo":{"hasNextPage":true,"endCursor":"next"}}`
				}
				return response(200, fmt.Sprintf(`{"data":{"%s":%s},"extensions":{"ignored":true}}`, tc.root, data)), nil
			})
			config := testConfig
			input := args(t, tc.input)
			if write {
				if _, err := Call(t.Context(), tc.name, input, config); err == nil || calls != 0 {
					t.Fatal("not gated")
				}
				config.AllowWrites = true
			}
			got, err := Call(t.Context(), tc.name, input, config)
			if err != nil || calls != 1 {
				t.Fatalf("calls=%d, err=%v", calls, err)
			}
			if tc.record == "" {
				if len(got) != 3 || got["endCursor"] != "next" || got["hasNextPage"] != true || len(got["items"].([]any)) != 1 {
					t.Fatal(got)
				}
			} else if len(got) != 1 || got[tc.record].(map[string]any)["id"] != "gid://shopify/Test/1" {
				t.Fatal(got)
			}
		})
	}
}

func TestSalesReport(t *testing.T) {
	mock(t, func(r *http.Request) (*http.Response, error) {
		var req struct{ Variables map[string]string }
		if json.NewDecoder(r.Body).Decode(&req) != nil || req.Variables["query"] != "created_at:>='2024-02-01T00:00:00Z' AND created_at:<'2024-03-01T00:00:00Z' AND (financial_status:paid)" {
			t.Fatal(req)
		}
		return response(200, `{"data":{"orders":{"nodes":[{"totalPriceSet":{"shopMoney":{"amount":"9007199254740992.01","currencyCode":"USD"}}},{"totalPriceSet":{"shopMoney":{"amount":"0.09","currencyCode":"USD"}}}],"pageInfo":{"hasNextPage":true}}}}`), nil
	})
	got, err := Call(t.Context(), "shopifySalesReport", args(t, `{"since":"2024-02-01","until":"2024-02-29","query":"financial_status:paid"}`), testConfig)
	if err != nil || got["ordersCount"] != 2 || got["revenue"] != "9007199254740992.10" || got["truncated"] != true || got["currencyCode"] != "USD" {
		t.Fatal(got, err)
	}
}

func TestRejectBeforeTransport(t *testing.T) {
	mock(t, func(*http.Request) (*http.Response, error) { t.Fatal("unexpected request"); return nil, nil })
	c := testConfig
	for _, host := range []string{"", "bad.myshopify.com.other", "other@a.myshopify.com", "https://bad.myshopify.com", "a.b.myshopify.com", "a.myshopify.com/", "a.myshopify.com:443", "a-.myshopify.com", "-a.myshopify.com", "127.0.0.1", "a.myshopify.com\n", strings.Repeat("x", 64) + ".myshopify.com"} {
		c.Shop = host
		if _, err := Call(t.Context(), "shopifyGetShop", nil, c); err == nil {
			t.Fatal(host)
		}
	}
	c = testConfig
	for _, secret := range []string{"", " x", "x\r\nHeader: value"} {
		c.AccessToken = secret
		if _, err := Call(t.Context(), "shopifyGetShop", nil, c); err == nil {
			t.Fatal("invalid token")
		}
	}
	c = testConfig
	c.AllowWrites = true
	for _, tc := range [][2]string{
		{"shopifyGraphQL", `{}`}, {"shopifyGetShop", `{"shop":"x.myshopify.com"}`}, {"shopifyGetShop", `{"allowWrites":true}`},
		{"shopifySearchCustomers", `{}`}, {"shopifySearchCustomers", `{"query":null}`}, {"shopifyGetOrder", `{"orderId":"#123"}`},
		{"shopifyGetProduct", `{"productId":"gid://shopify/Order/9"}`}, {"shopifyListOrders", `{"first":51}`}, {"shopifyListProducts", `{"first":0}`}, {"shopifyGetInventoryLevels", `{"first":21}`},
		{"shopifySalesReport", `{"since":"2025-02-29"}`}, {"shopifySalesReport", `{"since":"2025-01-02","until":"2025-01-01"}`},
		{"shopifyCreateProduct", `{"title":"a","status":"ACTIVE"}`}, {"shopifyUpdateProduct", `{"productId":"1"}`}, {"shopifyUpdateProduct", `{"productId":"1","status":"unknown"}`},
		{"shopifyAddTags", `{"resource":"order","resourceId":"1","tags":[]}`}, {"shopifyAddTags", `{"resource":"shop","resourceId":"1","tags":["sale"]}`},
		{"shopifyCreateDraftOrder", `{"lineItems":[{"variantId":"2","quantity":0}]}`}, {"shopifyCreateDraftOrder", `{"lineItems":[{"variantId":"2","quantity":1,"price":2}]}`},
	} {
		if _, err := Call(t.Context(), tc[0], args(t, tc[1]), c); !errors.Is(err, tools.ErrInput) {
			t.Fatal(tc, err)
		}
	}
}

func TestFailClosed(t *testing.T) {
	for _, tc := range []struct {
		name string
		code int
		body string
	}{
		{"transport", 0, ""}, {"redirect", 307, ""}, {"auth", 401, "shpat_synthetic"}, {"rate", 429, "shpat_synthetic"},
		{"malformed", 200, `{"shpat_synthetic"`}, {"null", 200, `{"data":{"productCreate":null}}`},
		{"oversize", 200, strings.Repeat(" ", maxResponse) + `{"data":{"productCreate":{"userErrors":[],"product":{"id":"1"}}}}`},
		{"graphql", 200, `{"errors":[{"message":"shpat_synthetic"}],"data":{"productCreate":{"userErrors":[],"product":{"id":"1"}}}}`},
		{"mutation", 200, `{"data":{"productCreate":{"userErrors":[{"message":"shpat_synthetic"}],"product":{"id":"1"}}}}`},
		{"missing errors", 200, `{"data":{"productCreate":{"product":{"id":"1"}}}}`},
		{"reflected", 200, `{"data":{"productCreate":{"userErrors":[],"product":{"id":"1","title":"shpat_\u0073ynthetic"}}}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			mock(t, func(r *http.Request) (*http.Response, error) {
				calls++
				if calls > 1 {
					t.Fatal("redirect or retry")
				}
				if tc.code == 0 {
					return nil, errors.New(testConfig.AccessToken)
				}
				res := response(tc.code, tc.body)
				res.Header.Set("Location", "https://example.invalid/")
				return res, nil
			})
			c := testConfig
			c.AllowWrites = true
			got, err := Call(context.Background(), "shopifyCreateProduct", args(t, `{"title":"test"}`), c)
			if err == nil || got != nil || calls != 1 || strings.Contains(err.Error(), c.AccessToken) {
				t.Fatal(got, err)
			}
		})
	}
}
