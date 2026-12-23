# pdfbox-android's optional JPEG-2000 codec (com.gemalto.jp2) is not shipped;
# R8 would refuse the release build over two classes that are not there.
-dontwarn com.gemalto.jp2.**

# The build's own check reads print classes out of the DEX to prove the
# engine really shipped — names stay put.
-keepnames class expo.modules.printarena.** { *; }
-keepnames class com.tom_roush.pdfbox.** { *; }
