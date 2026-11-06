// Reads declarations out of a stylesheet by selector, so a test names the selector it
// cares about instead of matching the text around it. Rules nested in @media or
// @supports are included in source order. The cascade is simplified to "the last
// matching declaration wins", which is enough for the single-purpose rules tested here.
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

export function parseRules(css) {
  return [...stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({
    selectors: selectors.split(",").map(selector => selector.trim().replace(/\s+/g, " ")).filter(Boolean),
    declarations: new Map([...body.matchAll(/(?:^|[;\s])([\w-]+):\s*([^;]+);?/g)].map(([, property, value]) => [property, value.trim()])),
  }));
}

// The value the last rule listing `selector` gives `property`, or undefined.
export function declared(css, selector, property) {
  return parseRules(css).filter(rule => rule.selectors.includes(selector) && rule.declarations.has(property)).at(-1)?.declarations.get(property);
}

// Pixel length such as "44px" as a number, or undefined.
export function declaredPixels(css, selector, property) {
  return Number(declared(css, selector, property)?.match(/^(\d+(?:\.\d+)?)px$/)?.[1]) || undefined;
}

// Like `declared`, but the first matching rule, which is the base rule before any media-query override.
export function declaredFirst(css, selector, property) {
  return parseRules(css).find(rule => rule.selectors.includes(selector) && rule.declarations.has(property))?.declarations.get(property);
}
