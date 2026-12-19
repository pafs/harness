function Fib(n: nat): nat {
  if n < 2 then n else Fib(n - 1) + Fib(n - 2)
}

method FibIter(n: nat) returns (f: nat)
  ensures f == Fib(n)
{
  if n == 0 { return 0; }
  var a, b := 0, 1;
  var i := 1;
  while i < n
    invariant 1 <= i <= n
    invariant a == Fib(i - 1) && b == Fib(i)
  {
    a, b := b, a + b;
    i := i + 1;
  }
  return b;
}
