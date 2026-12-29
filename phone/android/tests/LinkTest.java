package app.phone;

/** Run with: javac -d /tmp/t java/app/phone/Link.java tests/LinkTest.java && java -cp /tmp/t app.phone.LinkTest */
public final class LinkTest {
    private static int checks;

    private static void eq(Object want, Object got) {
        checks++;
        if (want == null ? got != null : !want.equals(got)) throw new AssertionError("want " + want + " got " + got);
    }

    public static void main(String[] args) {
        String s = "openpolsia-phone";
        Link link = Link.fromApp(s + "://pair?u=https%3A%2F%2FLaptop.tail1.ts.net%3A8443&c=abcd2345", s);
        eq("https://laptop.tail1.ts.net:8443", link.origin);
        eq("ABCD2345", link.code);
        eq(null, Link.fromApp(s + "://pair?u=https%3A%2F%2Fevil.example&c=ABCD2345", s));
        eq(null, Link.fromApp(s + "://pair?u=http%3A%2F%2Flaptop.tail1.ts.net&c=ABCD2345", s));
        eq(null, Link.fromApp(s + "://pair?u=https%3A%2F%2Fa.ts.net%40evil.example&c=ABCD2345", s));
        eq(null, Link.fromApp(s + "://pair?u=https%3A%2F%2Fevil.example%2F.ts.net&c=ABCD2345", s));
        eq(null, Link.fromApp(s + "://pair?u=https%3A%2F%2Flaptop.tail1.ts.net&c=short", s));
        eq(null, Link.fromApp("other://pair?u=https%3A%2F%2Flaptop.tail1.ts.net&c=ABCD2345", s));
        eq(null, Link.fromApp(s + "://pair?u=%zz&c=ABCD2345", s));

        eq("https://laptop.tail1.ts.net:8444", Link.typed(" laptop.tail1.ts.net ", "abcd-2345", 8444).origin);
        eq("https://laptop.tail1.ts.net:9000", Link.typed("laptop.tail1.ts.net:9000", "ABCD2345", 8444).origin);
        eq("ABCD2345", Link.typed("https://laptop.tail1.ts.net:8443/_phone/pair#ABCD2345", "", 8443).code);
        eq(null, Link.typed("laptop", "ABCD2345", 8443));
        eq(null, Link.typed("", "", 8443));

        String o = "https://laptop.tail1.ts.net:8443";
        eq(true, Link.same(o + "/sites/shop/", o));
        eq(false, Link.same("https://laptop.tail1.ts.net:8444/", o));
        eq(false, Link.same("https://laptop.tail1.ts.net/", o));
        eq(false, Link.same("http://laptop.tail1.ts.net:8443/", o));
        eq(false, Link.same("https://x@laptop.tail1.ts.net:8443/", o));
        eq(false, Link.same("javascript:alert(1)", o));
        eq(o + "/sites/shop/?a=1#b", Link.onLaptop("http://127.0.0.1:4319/sites/shop/?a=1#b", o));
        eq(o + "/", Link.onLaptop("http://localhost:4319", o));
        eq(null, Link.onLaptop("https://example.com/", o));
        System.out.println("Link: " + checks + " checks passed");
    }
}
