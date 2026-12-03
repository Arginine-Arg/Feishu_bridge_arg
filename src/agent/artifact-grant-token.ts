export function artifactGrantEpoch(token: string): string | undefined {
  return /^ab1_([a-f0-9]{32})_[A-Za-z0-9_-]{43}$/u.exec(token)?.[1];
}
