function Count(s: seq<int>, x: int): nat {
  if |s| == 0 then 0 else (if s[0] == x then 1 else 0) + Count(s[1..], x)
}

method CountOf(a: array<int>, x: int) returns (c: nat)
  ensures c == Count(a[..], x)
{
  c := 0;
  var i := a.Length;
  while i > 0
    invariant 0 <= i <= a.Length
    invariant c == Count(a[i..], x)
  {
    i := i - 1;
    assert a[i..][1..] == a[i + 1..];
    c := c + (if a[i] == x then 1 else 0);
  }
  assert a[0..] == a[..];
}
