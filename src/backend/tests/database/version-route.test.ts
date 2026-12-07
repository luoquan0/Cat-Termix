import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const source = readFileSync(
  new URL("../../database/database.ts", import.meta.url),
  "utf8",
);
const ast = ts.createSourceFile(
  "database.ts",
  source,
  ts.ScriptTarget.Latest,
  true,
);
const route = ast.statements.find(
  (s) =>
    ts.isExpressionStatement(s) &&
    ts.isCallExpression(s.expression) &&
    s.expression.arguments[0]?.getText(ast) === '"/version"',
) as ts.ExpressionStatement;
const callback = (route.expression as ts.CallExpression).arguments[2];

async function invoke(
  fetchGitHubAPI: ReturnType<typeof vi.fn>,
  localVersion = "2.7.1",
) {
  const handler = runInNewContext(
    ts.transpileModule(`(${callback.getText(ast)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    {
      getLocalVersion: () => localVersion,
      getLocalBuildId: () => "837a06a9fc5a",
      databaseLogger: { warn: vi.fn(), error: vi.fn() },
      fetchGitHubAPI,
      REPO_OWNER: "Termix-SSH",
      REPO_NAME: "Termix",
      compareSemver: (local: string, remote: string) =>
        local === remote ? 0 : local > remote ? 1 : -1,
    },
  );
  const res = { json: vi.fn(), status: vi.fn(), send: vi.fn() };
  res.status.mockReturnValue(res);
  await handler({ query: {} }, res);
  return res;
}

it("keeps the installed version when the update service is unreachable", async () => {
  const res = await invoke(vi.fn().mockRejectedValue(new Error("offline")));
  expect(res.json).toHaveBeenCalledWith({
    localVersion: "2.7.1",
    buildId: "837a06a9fc5a",
    status: "unknown",
  });
  expect(res.status).not.toHaveBeenCalled();
});
it("keeps the installed version if the release has no parseable version", async () => {
  const res = await invoke(
    vi.fn().mockResolvedValue({ data: { tag_name: "nightly" } }),
  );
  expect(res.json).toHaveBeenCalledWith({
    localVersion: "2.7.1",
    buildId: "837a06a9fc5a",
    status: "unknown",
  });
});
it("still reports a newer release when the check succeeds", async () => {
  const res = await invoke(
    vi.fn().mockResolvedValue({ data: { tag_name: "2.8.0" } }),
  );
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({
      localVersion: "2.7.1",
      buildId: "837a06a9fc5a",
      status: "requires_update",
      remoteVersion: "2.8.0",
    }),
  );
});

it("shows the full Cat-Termix build number without treating its suffix as an upstream update", async () => {
  const res = await invoke(
    vi.fn().mockResolvedValue({ data: { tag_name: "2.9.2" } }),
    "2.9.2-cat-termix.32",
  );
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({
      localVersion: "2.9.2-cat-termix.32",
      buildId: "837a06a9fc5a",
      status: "up_to_date",
      remoteVersion: "2.9.2",
    }),
  );
});
