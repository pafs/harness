function Next(n: nat): nat {
  if n % 2 == 0 then n / 2 else 3 * n + 1
}

function Iter(n: nat, k: nat): nat {
  if k == 0 then n else Iter(Next(n), k - 1)
}

method CollatzSteps(n: nat) returns (steps: nat)
  requires n >= 1
  ensures Iter(n, steps) == 1
  ensures forall k :: 0 <= k < steps ==> Iter(n, k) != 1
{
}
