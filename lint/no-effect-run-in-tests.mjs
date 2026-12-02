const runners = new Set([
  "runCallback",
  "runCallbackWith",
  "runFork",
  "runForkWith",
  "runPromise",
  "runPromiseExit",
  "runPromiseExitWith",
  "runPromiseWith",
  "runSync",
  "runSyncExit",
  "runSyncExitWith",
  "runSyncWith",
]);

const effectSource = /^(?:effect|@effect\/[\w-]+)(?:\/|$)/u;

const keyName = (node, computed) => {
  if (!computed && node.type === "Identifier") {
    return node.name;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked;
  }
};

export default {
  meta: {
    messages: {
      forbidden:
        "Do not call {{name}} in tests. Use it.effect or it.layer from @effect/vitest.",
    },
    schema: [],
    type: "problem",
  },
  create(context) {
    const report = (node, name) =>
      context.report({ data: { name }, messageId: "forbidden", node });
    return {
      ImportSpecifier(node) {
        const name = keyName(node.imported, false);
        if (runners.has(name) && effectSource.test(node.parent.source.value)) {
          report(node, name);
        }
      },
      MemberExpression(node) {
        const name = keyName(node.property, node.computed);
        if (runners.has(name)) {
          report(node.property, name);
        }
      },
      ObjectPattern(node) {
        for (const property of node.properties) {
          if (property.type !== "Property") {
            continue;
          }
          const name = keyName(property.key, property.computed);
          if (runners.has(name)) {
            report(property.key, name);
          }
        }
      },
    };
  },
};
