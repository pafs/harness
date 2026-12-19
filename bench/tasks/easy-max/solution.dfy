method Max(a: int, b: int) returns (r: int)
  ensures r >= a && r >= b
  ensures r == a || r == b
{ if a > b { r := a; } else { r := b; } }
