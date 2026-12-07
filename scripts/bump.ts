/**
 * Prints the next release tag from the commits since the last one.
 * Reads commit messages on stdin, takes the latest tag as `argv[2]`.
 *
 * Conventional Commits drive the bump: a breaking change is major, `feat` is
 * minor, anything else is a patch. Every merge to main releases, so the patch
 * is the floor rather than a reason to skip the release.
 */
const latest = process.argv[2] ?? "v0.0.0";
const messages = await Bun.stdin.text();

const [major, minor, patch] = latest
  .trim()
  .replace(/^v/, "")
  .split(".")
  .map((part) => Number.parseInt(part, 10));

if ([major, minor, patch].some((part) => !Number.isInteger(part)))
  throw new Error(`Not a release tag: ${latest}. Expected v<major>.<minor>.<patch>.`);

const breaking = /^[a-z]+(\(.+\))?!:|^BREAKING[ -]CHANGE:/m.test(messages);
const feature = /^feat(\(.+\))?:/m.test(messages);

const next = breaking
  ? `v${major + 1}.0.0`
  : feature
    ? `v${major}.${minor + 1}.0`
    : `v${major}.${minor}.${patch + 1}`;

console.log(next);
