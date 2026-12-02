import { Effect, Stream } from "effect";

export const collectBounded = Effect.fnUntraced(function* <E, R, E2>(
  source: Stream.Stream<Uint8Array, E, R>,
  limit: number,
  overflow: () => E2
) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  yield* Stream.runForEach(source, (chunk) =>
    Effect.suspend(() => {
      size += chunk.byteLength;
      if (size > limit) {
        return Effect.fail(overflow());
      }
      chunks.push(chunk);
      return Effect.void;
    })
  );
  return Buffer.concat(chunks, size);
});
