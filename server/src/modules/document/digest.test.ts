import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { sha256File, sha256Text } from "./digest";

// 标准测试向量：避免自己实现的哈希悄悄变了却没人发现
const ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

test("文本哈希与标准向量一致", () => {
  assert.equal(sha256Text("abc"), ABC);
});

test("文件哈希与文本哈希一致，且同样内容得到同样结果", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pk-digest-"));
  const file = path.join(dir, "note.md");
  await writeFile(file, "abc");
  assert.equal(await sha256File(file), ABC);
  // 分块读取的边界不影响结果
  await writeFile(file, "x".repeat(300_000));
  assert.equal(await sha256File(file), sha256Text("x".repeat(300_000)));
});
