function Count(s: seq<int>, x: int): nat {
  if |s| == 0 then 0 else (if s[0] == x then 1 else 0) + Count(s[1..], x)
}

method CountOf(a: array<int>, x: int) returns (c: nat)
  ensures c == Count(a[..], x)
{
}
