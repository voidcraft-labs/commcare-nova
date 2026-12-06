import java.lang.reflect.Field;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Locale;
import org.apache.lucene.analysis.standard.StandardTokenizerImpl;

/**
 * Run with OpenJDK 17 and the Elasticsearch 6.8.23 version of Lucene.
 *
 * java -classpath lucene-core-7.7.3.jar proof/native/java/ExtractSearchWordRules.java
 * The Maven Central jar's SHA-256 is
 * 8eb03335c1a3c6a8b188df74d761baa83569953582ab440b534c88449ea8e0de.
 */
class ExtractSearchWordRules {
    private static Object column(String name) throws Exception {
        Field field = StandardTokenizerImpl.class.getDeclaredField(name);
        field.setAccessible(true);
        return field.get(null);
    }

    private static String literal(char ch) {
        return String.format("\\u%04x", (int) ch);
    }

    public static void main(String[] args) throws Exception {
        if (Runtime.version().feature() != 17) throw new IllegalStateException("Use OpenJDK 17");
        char[] classification = (char[]) column("ZZ_CMAP");
        int[] offsets = (int[]) column("ZZ_ROWMAP");
        int[] transitions = (int[]) column("ZZ_TRANS");
        int[] attributes = (int[]) column("ZZ_ATTRIBUTE");
        int[] actions = (int[]) column("ZZ_ACTION");
        var boundaries = new ArrayList<Integer>();
        var classes = new ArrayList<Integer>();
        for (int i = 0; i < classification.length; i++) {
            if (i == 0 || classification[i] != classification[i - 1]) {
                boundaries.add(i);
                classes.add((int) classification[i]);
            }
        }

        // Commons Codec 1.10 checks UTF-16 units with Character.isLetter
        // and uses Locale.ENGLISH uppercase. Nonletters, including both
        // halves of supplementary letters, are removed.
        var letters = new StringBuilder();
        var expansions = new ArrayList<String>();
        for (int i = 0; i <= Character.MAX_VALUE; i++) {
            char ch = (char) i;
            if (!Character.isLetter(ch)) continue;
            int end = i;
            while (end < Character.MAX_VALUE && Character.isLetter((char) (end + 1))) end++;
            letters.append(literal(ch));
            if (end > i) letters.append("-").append(literal((char) end));
            for (; i <= end; i++) {
                ch = (char) i;
                if (ch <= 127) continue;
                String uppercase = String.valueOf(ch).toUpperCase(Locale.ENGLISH);
                if (uppercase.chars().anyMatch(letter -> letter >= 'A' && letter <= 'Z')) {
                    var escaped = new StringBuilder();
                    uppercase.chars().forEach(letter -> escaped.append(literal((char) letter)));
                    expansions.add("[" + quote(literal(ch)) + "," + quote(escaped.toString()) + "]");
                }
            }
            i--;
        }
        System.out.println("{\"boundaries\":" + boundaries + ",\"classes\":" + classes
                + ",\"offsets\":" + Arrays.toString(offsets) + ",\"transitions\":" + Arrays.toString(transitions)
                + ",\"attributes\":" + Arrays.toString(attributes) + ",\"actions\":" + Arrays.toString(actions)
                + ",\"letters\":" + quote(letters.toString()) + ",\"expansions\":[" + String.join(",", expansions) + "]}");
    }

    private static String quote(String escaped) {
        return "\"" + escaped + "\"";
    }
}
