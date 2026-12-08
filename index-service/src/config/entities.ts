/**
 * One tradable entity in the index basket.
 *
 * The Wikipedia article title and the Hacker News query are canonical anchors.
 * They are part of the published definition, so renaming or re-pointing an
 * entity is a formula change and needs a new index version.
 */
export interface EntityDefinition {
  /** Stable identifier used in snapshots and market metadata. */
  readonly id: string;
  /** Display name. */
  readonly label: string;
  /** Exact Wikipedia article title, including any disambiguation suffix. */
  readonly wikipediaArticle: string;
  /** Hacker News full-text query for story mentions. */
  readonly hackerNewsQuery: string;
  /**
   * Words a social post must also carry to be shown on this entity's page.
   *
   * Only needed where the label is an ordinary word too: "Solana" is a person's
   * name, and without this the page shows posts about a dog.
   */
  readonly socialTerms?: readonly string[];
}

/** Index basket version 1. Changing membership changes the index, so it is versioned. */
export const ENTITY_BASKET: readonly EntityDefinition[] = [
  {
    id: 'jensen-huang',
    label: 'Jensen Huang',
    wikipediaArticle: 'Jensen_Huang',
    hackerNewsQuery: 'Jensen Huang',
  },
  {
    id: 'nvidia',
    label: 'Nvidia',
    wikipediaArticle: 'Nvidia',
    hackerNewsQuery: 'Nvidia',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    wikipediaArticle: 'OpenAI',
    hackerNewsQuery: 'OpenAI',
  },
  {
    id: 'sam-altman',
    label: 'Sam Altman',
    wikipediaArticle: 'Sam_Altman',
    hackerNewsQuery: 'Sam Altman',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    wikipediaArticle: 'Anthropic',
    hackerNewsQuery: 'Anthropic',
  },
  {
    id: 'elon-musk',
    label: 'Elon Musk',
    wikipediaArticle: 'Elon_Musk',
    hackerNewsQuery: 'Elon Musk',
  },
  {
    id: 'solana',
    label: 'Solana',
    wikipediaArticle: 'Solana_(blockchain_platform)',
    hackerNewsQuery: 'Solana',
    // Not the ticker: "sol" is also the Croatian and Spanish word for sun and
    // salt, which put a salt-field post on the page.
    socialTerms: ['blockchain', 'crypto', 'defi', 'wallet', 'token', 'chain', 'web3'],
  },
];

/**
 * Perp-only names. They are not index constituents: each has its own signed
 * English-pageview baseline and prices from the live attention tape.
 */
export const PERP_ENTITIES: readonly EntityDefinition[] = [
  {
    id: 'trump',
    label: 'Donald Trump',
    wikipediaArticle: 'Donald_Trump',
    hackerNewsQuery: 'Donald Trump',
    socialTerms: ['president', 'politics', 'white house', 'republican', 'administration'],
  },
  {
    id: 'taylor-swift',
    label: 'Taylor Swift',
    wikipediaArticle: 'Taylor_Swift',
    hackerNewsQuery: 'Taylor Swift',
    socialTerms: ['music', 'album', 'song', 'tour', 'eras'],
  },
  {
    id: 'kendrick-lamar',
    label: 'Kendrick Lamar',
    wikipediaArticle: 'Kendrick_Lamar',
    hackerNewsQuery: 'Kendrick Lamar',
    socialTerms: ['music', 'album', 'song', 'rapper', 'tour'],
  },
  {
    id: 'drake',
    label: 'Drake',
    wikipediaArticle: 'Drake_(musician)',
    hackerNewsQuery: 'Drake',
    socialTerms: ['music', 'album', 'song', 'rapper', 'tour'],
  },
  {
    id: 'zuckerberg',
    label: 'Mark Zuckerberg',
    wikipediaArticle: 'Mark_Zuckerberg',
    hackerNewsQuery: 'Mark Zuckerberg',
    socialTerms: ['meta', 'facebook', 'ai', 'tech', 'ceo'],
  },
  {
    id: 'bezos',
    label: 'Jeff Bezos',
    wikipediaArticle: 'Jeff_Bezos',
    hackerNewsQuery: 'Jeff Bezos',
    socialTerms: ['amazon', 'blue origin', 'ai', 'tech', 'billionaire'],
  },
  {
    id: 'dario-amodei',
    label: 'Dario Amodei',
    wikipediaArticle: 'Dario_Amodei',
    hackerNewsQuery: 'Dario Amodei',
    socialTerms: ['anthropic', 'ai', 'tech', 'ceo'],
  },
  {
    id: 'mira-murati',
    label: 'Mira Murati',
    wikipediaArticle: 'Mira_Murati',
    hackerNewsQuery: 'Mira Murati',
    socialTerms: ['thinking machines', 'ai', 'tech', 'openai'],
  },
  {
    id: 'beyonce',
    label: 'Beyoncé',
    wikipediaArticle: 'Beyoncé',
    hackerNewsQuery: 'Beyoncé',
    socialTerms: ['music', 'album', 'song', 'tour', 'cowboy'],
  },
  {
    id: 'bad-bunny',
    label: 'Bad Bunny',
    wikipediaArticle: 'Bad_Bunny',
    hackerNewsQuery: 'Bad Bunny',
    socialTerms: ['music', 'album', 'song', 'tour', 'puerto rico'],
  },
  {
    id: 'mrbeast',
    label: 'MrBeast',
    wikipediaArticle: 'MrBeast',
    hackerNewsQuery: 'MrBeast',
    socialTerms: ['youtube', 'video', 'creator', 'feastables'],
  },
  {
    id: 'zendaya',
    label: 'Zendaya',
    wikipediaArticle: 'Zendaya',
    hackerNewsQuery: 'Zendaya',
    socialTerms: ['actress', 'film', 'fashion', 'euphoria', 'spider-man'],
  },
  {
    id: 'ronaldo',
    label: 'Cristiano Ronaldo',
    wikipediaArticle: 'Cristiano_Ronaldo',
    hackerNewsQuery: 'Cristiano Ronaldo',
    socialTerms: ['football', 'soccer', 'al nassr', 'portugal'],
  },
  {
    id: 'messi',
    label: 'Lionel Messi',
    wikipediaArticle: 'Lionel_Messi',
    hackerNewsQuery: 'Lionel Messi',
    socialTerms: ['football', 'soccer', 'inter miami', 'argentina'],
  },
  {
    id: 'lebron',
    label: 'LeBron James',
    wikipediaArticle: 'LeBron_James',
    hackerNewsQuery: 'LeBron James',
    socialTerms: ['basketball', 'nba', 'lakers'],
  },
  {
    id: 'caitlin-clark',
    label: 'Caitlin Clark',
    wikipediaArticle: 'Caitlin_Clark',
    hackerNewsQuery: 'Caitlin Clark',
    socialTerms: ['basketball', 'wnba', 'indiana', 'fever'],
  },
  {
    id: 'vance',
    label: 'JD Vance',
    wikipediaArticle: 'JD_Vance',
    hackerNewsQuery: 'JD Vance',
    socialTerms: ['senator', 'vice president', 'politics', 'ohio', 'white house'],
  },
  {
    id: 'newsom',
    label: 'Gavin Newsom',
    wikipediaArticle: 'Gavin_Newsom',
    hackerNewsQuery: 'Gavin Newsom',
    socialTerms: ['governor', 'california', 'politics', 'democrat'],
  },
];
