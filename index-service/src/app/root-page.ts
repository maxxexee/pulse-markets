/**
 * What the root serves. The hero is published at /app/ beside the files it
 * loads, so the domain landing on the hero is a redirect to that page instead
 * of a second copy of it. Both the dev server and the export answer the root
 * with this string, so the two cannot disagree.
 *
 * The card tags repeat the hero's, because a link preview seeks the root and
 * does not follow a meta refresh: without them the domain would preview as a
 * bare title while the page it opens carries the real card.
 */
export const ROOT_REDIRECT = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="theme-color" content="#070707" />
    <title>PULSE | Trade what the world is talking about</title>
    <meta name="description" content="PULSE scores cultural attention every day, signs the result, and publishes it as an index anyone can check. Trade what the world is talking about." />
    <link rel="canonical" href="https://pulsemarkets.tech/app/" />
    <link rel="icon" href="/app/favicon.svg" type="image/svg+xml" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="PULSE" />
    <meta property="og:title" content="PULSE | Trade what the world is talking about" />
    <meta property="og:description" content="A signed daily attention index, published so anyone can check the number behind the market." />
    <meta property="og:url" content="https://pulsemarkets.tech/" />
    <meta property="og:image" content="https://pulsemarkets.tech/app/sample.webp" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="PULSE | Trade what the world is talking about" />
    <meta name="twitter:description" content="A signed daily attention index, published so anyone can check the number behind the market." />
    <meta http-equiv="refresh" content="0; url=/app/" />
  </head>
  <body>
    <a href="/app/">PULSE</a>
  </body>
</html>
`;
