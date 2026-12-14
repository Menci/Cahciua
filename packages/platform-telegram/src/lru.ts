export const getLru = <K, V>(cache: Map<K, V>, key: K): V | undefined => {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
};

export const setLru = <K, V>(cache: Map<K, V>, key: K, value: V, maxSize: number): void => {
  cache.delete(key);
  if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
};
