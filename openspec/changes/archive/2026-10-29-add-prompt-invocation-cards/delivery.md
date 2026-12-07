# Delivery

- patch/collapse-expanded-input a304ee3f55868eea89393f58de6fdee35dd348c5 (descendant of patch/message-origin a0f8e5a07)
- patch/prompt-invocation-cards 8bc9ceb04a1fdc20a0722a85f80470a9cbfea3fe (descendant of patch/collapse-expanded-input)
- ci 98ced8faf9dbc1087153f4fa9c4ff1b1cafa67bd registers both (PATCH_ORDER, CHAIN_EDGES, workflow fetch/rebuild/gates, README, docs/downstream-changes.md, MAINTAIN.md)
- Local replay with upstream 14c811841 and all current inputs: green; npm run check and focused gates pass.
- Upstream Sync against the latest upstream still fails at the pre-existing ci/.github/workflows/ci.yml conflict (owned by another session).
