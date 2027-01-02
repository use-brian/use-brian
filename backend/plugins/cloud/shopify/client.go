package shopify

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"regexp"
	"strings"
	"time"

	"use-brian-v2/backend/tools"
)

// Config must come from the trusted installation, never from tool arguments.
type Config struct {
	Shop        string `json:"shop"`
	AccessToken string `json:"accessToken"`
	AllowWrites bool   `json:"allowWrites"`
}

const apiPath = "/admin/api/2026-04/graphql.json"
const maxResponse = 1 << 20

var (
	shopDomain  = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.myshopify\.com$`)
	token       = regexp.MustCompile(`^[!-~]+$`)
	decimal     = regexp.MustCompile(`^-?[0-9]{1,24}(\.[0-9]{1,12})?$`)
	errResponse = errors.New("shopify: invalid or incomplete response")
)

// Call executes one catalog operation without retries, including on ambiguous
// mutation failures. Remote messages may contain confidential input or headers.
func Call(ctx context.Context, name string, args map[string]json.RawMessage, config Config) (map[string]any, error) {
	for _, op := range operations {
		if op.name != name {
			continue
		}
		if !shopDomain.MatchString(config.Shop) || len(config.AccessToken) > 4096 || !token.MatchString(config.AccessToken) {
			return nil, errors.New("shopify: invalid shop or access token configuration")
		}
		if !config.AllowWrites && !strings.HasPrefix(op.document, "query ") {
			return nil, errors.New("shopify: writes disabled")
		}
		vars, err := op.variables(args)
		if err != nil {
			return nil, err
		}
		return op.execute(ctx, config, vars)
	}
	return nil, tools.ErrInput
}

func (op operation) execute(ctx context.Context, c Config, vars map[string]any) (map[string]any, error) {
	body, err := json.Marshal(map[string]any{"query": op.document, "variables": vars})
	if err != nil {
		return nil, tools.ErrInput
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://"+c.Shop+apiPath, bytes.NewReader(body))
	if err != nil {
		return nil, tools.ErrCall
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Shopify-Access-Token", c.AccessToken)
	client := http.Client{Timeout: 25 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, tools.ErrCall
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("shopify: HTTP status %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil || len(raw) > maxResponse {
		return nil, errResponse
	}
	var envelope struct {
		Data       map[string]map[string]any `json:"data"`
		Errors     []json.RawMessage         `json:"errors"`
		Extensions struct {
			Search []struct {
				Warnings []json.RawMessage `json:"warnings"`
			} `json:"search"`
		} `json:"extensions"`
	}
	if json.Unmarshal(raw, &envelope) != nil {
		return nil, errResponse
	}
	if len(envelope.Errors) > 0 {
		return nil, errors.New("shopify: GraphQL error; check access scopes, filters and API limits")
	}
	// Silently ignored filters can broaden customer results or inflate reports.
	for _, search := range envelope.Extensions.Search {
		if len(search.Warnings) > 0 {
			return nil, errors.New("shopify: unsupported search filters")
		}
	}
	root := envelope.Data[op.root]
	if len(root) == 0 || containsToken(root, c.AccessToken) {
		return nil, errResponse
	}
	return op.result(root)
}

// Check decoded strings too, so a JSON-escaped reflection cannot expose a token.
func containsToken(value any, secret string) bool {
	switch v := value.(type) {
	case string:
		return strings.Contains(v, secret)
	case map[string]any:
		for k, item := range v {
			if strings.Contains(k, secret) || containsToken(item, secret) {
				return true
			}
		}
	case []any:
		for _, item := range v {
			if containsToken(item, secret) {
				return true
			}
		}
	}
	return false
}

func (op operation) result(root map[string]any) (map[string]any, error) {
	if op.pageLimit > 0 || op.name == "shopifySalesReport" {
		nodes, ok := root["nodes"].([]any)
		page, _ := root["pageInfo"].(map[string]any)
		more, hasPage := page["hasNextPage"].(bool)
		if !ok || !hasPage {
			return nil, errResponse
		}
		if op.name == "shopifySalesReport" {
			return salesReport(nodes, more)
		}
		cursor, _ := page["endCursor"].(string)
		if len(nodes) > op.pageLimit || (more && cursor == "") {
			return nil, errResponse
		}
		for _, node := range nodes {
			record, _ := node.(map[string]any)
			if id, _ := record["id"].(string); id == "" {
				return nil, errResponse
			}
		}
		return map[string]any{"items": nodes, "hasNextPage": more, "endCursor": cursor}, nil
	}
	key := op.root
	if op.payload != "" {
		issues, ok := root["userErrors"].([]any)
		if !ok {
			return nil, errResponse
		}
		if len(issues) > 0 {
			return nil, errors.New("shopify: mutation rejected; check supplied values and permissions")
		}
		key = op.payload
		root, _ = root[key].(map[string]any)
	}
	if id, _ := root["id"].(string); id == "" {
		return nil, errResponse
	}
	return map[string]any{key: root}, nil
}

// Keep Shopify decimal precision rather than summing binary floating point or
// assuming every currency has two fractional digits.
func salesReport(nodes []any, more bool) (map[string]any, error) {
	if len(nodes) > 100 {
		return nil, errResponse
	}
	var total big.Rat
	scale := 0
	currency := ""
	for _, node := range nodes {
		order, _ := node.(map[string]any)
		price, _ := order["totalPriceSet"].(map[string]any)
		money, _ := price["shopMoney"].(map[string]any)
		amount, _ := money["amount"].(string)
		code, _ := money["currencyCode"].(string)
		if code == "" || (currency != "" && code != currency) || !decimal.MatchString(amount) {
			return nil, errResponse
		}
		currency = code
		_, fraction, _ := strings.Cut(amount, ".")
		scale = max(scale, len(fraction))
		value, ok := new(big.Rat).SetString(amount)
		if !ok {
			return nil, errResponse
		}
		total.Add(&total, value)
	}
	return map[string]any{"ordersCount": len(nodes), "currencyCode": currency, "revenue": total.FloatString(scale), "truncated": more}, nil
}
