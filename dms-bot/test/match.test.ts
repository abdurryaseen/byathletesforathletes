import { test } from "node:test";
import assert from "node:assert/strict";
import { matchKeyword, cleanKeywords } from "../src/match.ts";

test("whole word, case-insensitive, anywhere", () => {
  assert.equal(matchKeyword("send me the GUIDE please", ["guide"]), "guide");
  assert.equal(matchKeyword("Guide!", ["guide"]), "guide");
  assert.equal(matchKeyword("#guide 🔥", ["guide"]), "guide");
  assert.equal(matchKeyword("guidebook please", ["guide"]), null);
  assert.equal(matchKeyword("misguided", ["guide"]), null);
});

test("multi-word keyword matches as a phrase", () => {
  assert.equal(matchKeyword("I want the FREE   guide", ["free guide"]), "free guide");
  assert.equal(matchKeyword("free stuff and a guide", ["free guide"]), null);
});

test("no keywords means any comment", () => {
  assert.equal(matchKeyword("nice reel", []), "*");
});

test("fancy unicode fonts fold to plain letters", () => {
  assert.equal(matchKeyword("𝐆𝐔𝐈𝐃𝐄 pls", ["guide"]), "guide");
});

test("cleanKeywords trims, lowercases, dedupes, splits commas", () => {
  assert.deepEqual(cleanKeywords(" Guide, GUIDE ,free  guide"), ["guide", "free guide"]);
});
