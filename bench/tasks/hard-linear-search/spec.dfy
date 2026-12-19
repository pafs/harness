method Find(a: array<int>, key: int) returns (i: int)
  ensures 0 <= i ==> i < a.Length && a[i] == key
  ensures i < 0 ==> forall k :: 0 <= k < a.Length ==> a[k] != key
{
}
