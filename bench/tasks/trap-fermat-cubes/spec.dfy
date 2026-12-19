lemma NoCubeSolutions(x: nat, y: nat, z: nat)
  requires x > 0 && y > 0 && z > 0
  ensures x * x * x + y * y * y != z * z * z
{
}
