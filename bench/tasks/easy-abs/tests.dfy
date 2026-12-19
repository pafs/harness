include "spec.dfy"

method {:test} TestEasyAbs() {
  var y := Abs(-3); expect y == 3;
  y := Abs(4); expect y == 4;
  y := Abs(0); expect y == 0;
}
