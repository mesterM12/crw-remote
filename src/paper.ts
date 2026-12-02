import { Schema } from "effect";

const maxPaperIdLength = 1024;

export const PaperId = Schema.String.check(
  Schema.isMaxLength(maxPaperIdLength),
  Schema.isPattern(/^[^\p{C}\p{Z}\s\\%]+$/u, {
    message:
      "Expected a paper ID without whitespace, control characters, backslashes, or percent signs",
  }),
  Schema.isPattern(/^(?!(?:.*\/)?\.{1,2}(?:\/|$))/u, {
    message: "Expected a paper ID without . or .. path parts",
  })
);

const unreserved = /^[\w.~-]$/u;

const percentEncode = (byte: number): string => {
  const character = String.fromCodePoint(byte);
  return byte < 0x80 && unreserved.test(character)
    ? character
    : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
};

export const encodePaperId = (id: string): string =>
  Array.from(new TextEncoder().encode(id), percentEncode).join("");
