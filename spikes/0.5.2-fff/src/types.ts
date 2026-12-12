export interface SearchHits {
  readonly total: number;
  readonly paths: readonly string[];
}

export interface Engine {
  readonly name: string;
  /** De onde veio o binário nativo ou o executável usado (para o relatório). */
  readonly nativePath: string | null;
  /** Indexa a pasta e devolve o número de arquivos indexados. */
  index(root: string): Promise<number>;
  search(query: string, limit: number): SearchHits;
  dispose(): void;
}
