package shopify

import (
	"encoding/json"
	"regexp"
	"strings"
	"time"

	"use-brian-v2/backend/tools"
)

var numericID = regexp.MustCompile(`^[1-9][0-9]{0,19}$`)

func gid(kind, value string) (string, error) {
	prefix := "gid://shopify/" + kind + "/"
	number := strings.TrimPrefix(value, prefix)
	if kind == "" || !numericID.MatchString(number) {
		return "", tools.ErrInput
	}
	return prefix + number, nil
}

// Check the catalog allowlist before constructing any GraphQL input objects.
func (op operation) variables(args map[string]json.RawMessage) (map[string]any, error) {
	info := op.info()
	for _, key := range info.RequiredInputs {
		if _, ok := args[key]; !ok {
			return nil, tools.ErrInput
		}
	}
	values := map[string]any{}
	remaining := 64 << 10
	for key, raw := range args {
		remaining -= len(raw)
		if remaining < 0 {
			return nil, tools.ErrInput
		}
		field, ok := info.InputSpec.Fields[key]
		if !ok {
			return nil, tools.ErrInput
		}
		switch key {
		case "first":
			var n int
			if json.Unmarshal(raw, &n) != nil || n < 1 || n > op.pageLimit {
				return nil, tools.ErrInput
			}
			values[key] = n
		case "tags":
			var tags []string
			if json.Unmarshal(raw, &tags) != nil || len(tags) == 0 || len(tags) > 50 {
				return nil, tools.ErrInput
			}
			for _, tag := range tags {
				if strings.TrimSpace(tag) == "" || len(tag) > 255 {
					return nil, tools.ErrInput
				}
			}
			values[key] = tags
		case "lineItems":
			var lines []map[string]json.RawMessage
			if json.Unmarshal(raw, &lines) != nil || len(lines) == 0 || len(lines) > 50 {
				return nil, tools.ErrInput
			}
			items := make([]map[string]any, 0, len(lines))
			for _, line := range lines {
				var id string
				var quantity int
				if len(line) != 2 || json.Unmarshal(line["variantId"], &id) != nil || json.Unmarshal(line["quantity"], &quantity) != nil || quantity < 1 || quantity > 10000 {
					return nil, tools.ErrInput
				}
				variant, err := gid("ProductVariant", id)
				if err != nil {
					return nil, err
				}
				items = append(items, map[string]any{"variantId": variant, "quantity": quantity})
			}
			values[key] = items
		default:
			var value string
			if field.Type != "string" || json.Unmarshal(raw, &value) != nil || strings.TrimSpace(value) == "" || len(value) > 8192 {
				return nil, tools.ErrInput
			}
			switch key {
			case "productId", "orderId", "customerId":
				kind := map[string]string{"productId": "Product", "orderId": "Order", "customerId": "Customer"}[key]
				id, err := gid(kind, value)
				if err != nil {
					return nil, err
				}
				value = id
			case "status":
				if value != "DRAFT" && value != "ACTIVE" && value != "ARCHIVED" {
					return nil, tools.ErrInput
				}
			}
			values[key] = value
		}
	}
	if op.pageLimit > 0 && values["first"] == nil {
		values["first"] = 10
	}
	switch op.name {
	case "shopifyGetInventoryLevels":
		var filters []string
		if product, ok := values["productId"].(string); ok {
			filters = append(filters, "product_id:"+strings.TrimPrefix(product, "gid://shopify/Product/"))
		}
		if sku, ok := values["sku"].(string); ok {
			escaped := strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(sku)
			filters = append(filters, `sku:"`+escaped+`"`)
		}
		return map[string]any{"first": values["first"], "cursor": values["cursor"], "query": strings.Join(filters, " ")}, nil
	case "shopifySalesReport":
		return reportVariables(values)
	case "shopifyAddTags":
		kind := map[string]string{"product": "Product", "customer": "Customer", "order": "Order"}[values["resource"].(string)]
		id, err := gid(kind, values["resourceId"].(string))
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": id, "tags": values["tags"]}, nil
	case "shopifyUpdateProduct", "shopifyCreateProduct":
		if op.name == "shopifyUpdateProduct" {
			if len(values) == 1 {
				return nil, tools.ErrInput
			}
			values["id"] = values["productId"]
			delete(values, "productId")
		} else {
			values["status"] = "DRAFT"
		}
		if desc, ok := values["description"]; ok {
			values["descriptionHtml"] = desc
			delete(values, "description")
		}
		return map[string]any{"product": values}, nil
	case "shopifyCreateDraftOrder":
		if id, ok := values["customerId"]; ok {
			values["purchasingEntity"] = map[string]any{"customerId": id}
			delete(values, "customerId")
		}
		return map[string]any{"input": values}, nil
	}
	return values, nil
}

func reportVariables(values map[string]any) (map[string]any, error) {
	since, _ := values["since"].(string)
	until, _ := values["until"].(string)
	var filters []string
	if since != "" {
		day, err := time.Parse(time.DateOnly, since)
		if err != nil {
			return nil, tools.ErrInput
		}
		filters = append(filters, `created_at:>='`+day.Format(time.RFC3339)+`'`)
	}
	if until != "" {
		day, err := time.Parse(time.DateOnly, until)
		if err != nil || since > until || until == "9999-12-31" {
			return nil, tools.ErrInput
		}
		filters = append(filters, `created_at:<'`+day.AddDate(0, 0, 1).Format(time.RFC3339)+`'`)
	}
	if query, ok := values["query"].(string); ok {
		filters = append(filters, "("+query+")")
	}
	return map[string]any{"query": strings.Join(filters, " AND ")}, nil
}
