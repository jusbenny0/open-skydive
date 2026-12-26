# Contributor cards

Run `node tools/contributors/generate.mjs` with Node 24 and an authenticated GitHub CLI.
The four self-contained SVGs, avatar cache and linked directory go to `out/contributor-cards/`.

- `people.json` keeps the order of existing credits. Add a GitHub login here to credit work outside a PR.
- The generator appends authors of merged PRs targeting `main` in first-merge order, skipping bots, deleted accounts and duplicate logins.
- Use `--refresh` to refetch cached avatars. A failed download keeps the last good avatar. If a new profile has no usable image, publication stops and the previous cards stay live.
- Use `--sync` when preparing a documentation PR to update `people.json` and both READMEs’ inline profile links together.

[Contributor cards](../../.github/workflows/contributors.yml) runs on pushes to `main`. Daily and manual runs also refresh existing avatars.
The workflow publishes changed files only to the [contributor-cards branch](https://github.com/Valen-Team/open-skydive/tree/contributor-cards).
Both READMEs load the cards from that branch and link to its complete directory. The inline links are a snapshot reviewed with the docs.
