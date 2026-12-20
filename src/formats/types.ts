/** A string extracted from a game file. */
export interface ParsedString {
  key: string;
  source: string;
  context?: string;
}

/** A translation ready to serialize. */
export interface OutString {
  key: string;
  source: string;
  text: string;
}

export interface Format {
  id: string;
  /**
   * Some formats require the entire file to preserve references and structure.
   * For those formats serialize receives the original plus all strings,
   * including source text for untranslated entries.
   */
  skeleton?: boolean;
  /** Optional format-specific checks. */
  validate?(text: string): string[];
  /** Match a path relative to source/ with forward slashes. */
  matches(path: string): boolean;
  parse(path: string, content: string): ParsedString[];
  serialize(path: string, strings: OutString[], original?: string): string;
}
