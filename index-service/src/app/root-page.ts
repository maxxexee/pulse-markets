/**
 * What the root serves. The hero is published at /app/ beside the files it
 * loads, so the domain landing on the hero is a redirect to that page instead
 * of a second copy of it. Both the dev server and the export answer the root
 * with this string, so the two cannot disagree.
 */
export const ROOT_REDIRECT = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>PULSE</title>
    <link rel="canonical" href="https://pulsemarkets.tech/app/" />
    <meta http-equiv="refresh" content="0; url=/app/" />
  </head>
  <body>
    <a href="/app/">PULSE</a>
  </body>
</html>
`;
