# proto/ — pinned upstream contracts

These `.proto` files are **copies** of the public gRPC contracts published by the
two data plugins. They are the only integration surface this plugin uses for
order-book data (see `specs/API_CONTRACTS.md`).

| File | Source of truth | Service |
|---|---|---|
| `polymarket_data.proto` | `plugins/polymarket-data-plugin/proto/polymarket_data.proto` | `polymarketdata.v1.PolymarketDataService` |
| `kalshi_data.proto` | `plugins/kalshi-data-plugin/proto/kalshi_data.proto` | `kalshidata.v1.KalshiDataService` |

## Rules

- **Do not hand-edit these files.** They are pinned copies. To pick up a contract
  change, edit the proto in the owning data plugin, then re-copy it here and
  regenerate the TypeScript clients.
- Only depend on the published contract — never on the data plugins' internal Go
  code, database, or Kafka topics.
- The `go_package` option is retained as-is; it is irrelevant to TypeScript
  generation and left untouched to keep these byte-for-byte copies of the source.

## Refresh

```bash
cp ../../polymarket-data-plugin/proto/polymarket_data.proto ./polymarket_data.proto
cp ../../kalshi-data-plugin/proto/kalshi_data.proto ./kalshi_data.proto
# then regenerate clients (client generation is set up in M0)
```
