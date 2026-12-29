package app.phone;

import java.io.UnsupportedEncodingException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLDecoder;
import java.util.Locale;
import java.util.regex.Pattern;

/** Reading pairing links and sorting addresses. No Android in here, so it can be tested on any computer. */
final class Link {
    /** Only addresses inside a Tailscale network are accepted. */
    private static final Pattern HOST = Pattern.compile("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+ts\\.net$");
    private static final Pattern CODE = Pattern.compile("^[A-Z0-9]{8}$");

    final String origin;
    final String code;

    private Link(String origin, String code) {
        this.origin = origin;
        this.code = code;
    }

    /** "openpolsia-phone://pair?u=https://laptop.tail1.ts.net:8443&c=ABCD2345", or null. */
    static Link fromApp(String text, String scheme) {
        String start = scheme + "://pair?";
        if (text == null || !text.startsWith(start)) return null;
        String address = null;
        String code = null;
        for (String part : text.substring(start.length()).split("#")[0].split("&")) {
            if (part.startsWith("u=")) address = decode(part.substring(2));
            if (part.startsWith("c=")) code = decode(part.substring(2));
        }
        return address == null ? null : of(address, code, -1);
    }

    /** What someone types: the laptop's address (or the whole link) and the code. */
    static Link typed(String address, String code, int usualPort) {
        String text = address == null ? "" : address.trim();
        int hash = text.indexOf('#');
        if (hash >= 0) {
            if (code == null || code.trim().isEmpty()) code = text.substring(hash + 1);
            text = text.substring(0, hash);
        }
        if (!text.contains("://")) text = "https://" + text;
        return of(text, code, usualPort);
    }

    private static Link of(String address, String code, int usualPort) {
        String clean = code == null ? "" : code.toUpperCase(Locale.ROOT).replaceAll("[^A-Z0-9]", "");
        URI uri = parse(address);
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme()) || uri.getRawUserInfo() != null) return null;
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
        int port = uri.getPort() == -1 ? usualPort : uri.getPort();
        if (!HOST.matcher(host).matches() || port > 65535 || !CODE.matcher(clean).matches()) return null;
        return new Link("https://" + host + (port == -1 || port == 443 ? "" : ":" + port), clean);
    }

    static String host(String origin) {
        URI uri = parse(origin);
        return uri == null || uri.getHost() == null ? "" : uri.getHost();
    }

    /** True when the address belongs to the paired laptop app. */
    static boolean same(String url, String origin) {
        URI a = parse(url);
        URI b = parse(origin);
        if (a == null || b == null || a.getHost() == null || a.getRawUserInfo() != null) return false;
        return "https".equalsIgnoreCase(a.getScheme()) && a.getHost().equalsIgnoreCase(b.getHost()) && port(a) == port(b);
    }

    /** Pages sometimes link to "this computer". On the phone that means the laptop. Null if it is not such a link. */
    static String onLaptop(String url, String origin) {
        URI uri = parse(url);
        if (uri == null || !"http".equalsIgnoreCase(uri.getScheme())) return null;
        if (!"127.0.0.1".equals(uri.getHost()) && !"localhost".equalsIgnoreCase(uri.getHost())) return null;
        String path = uri.getRawPath() == null || uri.getRawPath().isEmpty() ? "/" : uri.getRawPath();
        String query = uri.getRawQuery() == null ? "" : "?" + uri.getRawQuery();
        String hash = uri.getRawFragment() == null ? "" : "#" + uri.getRawFragment();
        return origin + path + query + hash;
    }

    private static int port(URI uri) {
        return uri.getPort() == -1 ? 443 : uri.getPort();
    }

    private static URI parse(String text) {
        if (text == null) return null;
        try {
            return new URI(text);
        } catch (URISyntaxException e) {
            return null;
        }
    }

    private static String decode(String text) {
        try {
            return URLDecoder.decode(text, "UTF-8");
        } catch (UnsupportedEncodingException e) {
            throw new AssertionError(e);
        } catch (IllegalArgumentException e) {
            return "";
        }
    }
}
