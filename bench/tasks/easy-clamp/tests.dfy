include "spec.dfy"

method {:test} TestEasyClamp() {
  var r := Clamp(5, 0, 10); expect r == 5;
  r := Clamp(-3, 0, 10); expect r == 0;
  r := Clamp(42, 0, 10); expect r == 10;
}
