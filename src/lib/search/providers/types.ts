export interface SearchQueryOptions {
  categories?: string[];
  engines?: string[];
  language?: string;
  pageno?: number;
  time_range?: 'day' | 'week' | 'month' | 'year';
  skipPiiScrub?: boolean;
}

export type SearchResult = {
  title: string;
  url: string;
  img_src?: string;
  thumbnail_src?: string;
  thumbnail?: string;
  content?: string;
  author?: string;
  iframe_src?: string;
  publishedDate?: string;
  engines?: string[];
  category?: string;
  score?: number;
};

export interface ProviderSearchResponse {
  results: SearchResult[];
  suggestions?: string[];
}

export type SearchProviderId = 'searxng' | 'brave';

export interface SearchProvider {
  readonly id: SearchProviderId;
  search(
    query: string,
    opts?: SearchQueryOptions,
  ): Promise<ProviderSearchResponse>;
}