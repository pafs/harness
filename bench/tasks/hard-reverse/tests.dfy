include "spec.dfy"

method {:test} TestHardReverse() {
  var r := Reverse([1, 2, 3]); expect r == [3, 2, 1];
  r := Reverse([]); expect r == [];
}
