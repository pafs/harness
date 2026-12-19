include "spec.dfy"

method {:test} TestHardArrayMax() {
  var a := new int[] [3, 9, -2, 9, 4];
  var m := ArrayMax(a); expect m == 9;
  a := new int[] [-5];
  m := ArrayMax(a); expect m == -5;
}
