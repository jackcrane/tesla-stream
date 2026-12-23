/** Largest index i with arr[i] <= value (0 if none). `test(i)` (monotonic true->false) and length `n` can override. */
export function bsearch(arr, value, test, n) {
  test = test || ((i) => arr[i] <= value);
  let lo = 0, hi = (n || arr.length) - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (test(mid)) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}
