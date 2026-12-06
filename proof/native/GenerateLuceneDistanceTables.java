import java.lang.reflect.Field;
import java.util.Arrays;
import java.util.stream.Collectors;
import org.apache.lucene.util.SloppyMath;

/**
 * Extract the floating-point constants and lookup tables from the pinned
 * Apache Lucene 7.7.3 binary under the Apache License, Version 2.0.
 * Run with JDK 17 and lucene-core 7.7.3 on the classpath.
 */
class GenerateLuceneDistanceTables {
    private static Object member(String name) throws ReflectiveOperationException {
        Field field = SloppyMath.class.getDeclaredField(name);
        field.setAccessible(true);
        return field.get(null);
    }

    public static void main(String[] args) throws ReflectiveOperationException {
        String[] names = {
            "SIN_COS_DELTA_HI", "SIN_COS_DELTA_LO", "SIN_COS_INDEXER",
            "ASIN_MAX_VALUE_FOR_TABS", "ASIN_DELTA", "ASIN_INDEXER",
            "ASIN_PIO2_HI", "ASIN_PIO2_LO", "ASIN_PS0", "ASIN_PS1", "ASIN_PS2",
            "ASIN_PS3", "ASIN_PS4", "ASIN_PS5", "ASIN_QS1", "ASIN_QS2",
            "ASIN_QS3", "ASIN_QS4", "TO_RADIANS", "TO_METERS",
            "sinTab", "cosTab", "asinTab", "asinDer1DivF1Tab", "asinDer2DivF2Tab",
            "asinDer3DivF3Tab", "asinDer4DivF4Tab",
        };
        System.out.println("{");
        for (int i = 0; i < names.length; i++) {
            Object value = member(names[i]);
            String decimal = value instanceof double[] values
                ? Arrays.stream(values).mapToObj(Double::toString).collect(Collectors.joining(","))
                : value.toString();
            System.out.printf("  \"%s\": \"%s\"%s%n", names[i], decimal, i == names.length - 1 ? "" : ",");
        }
        System.out.println("}");
    }
}
