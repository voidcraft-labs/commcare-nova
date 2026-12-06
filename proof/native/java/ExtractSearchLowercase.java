/** Emit the pinned OpenJDK 17 simple lowercase map used by Lucene 7.7.3. */
class ExtractSearchLowercase {
    public static void main(String[] args) {
        if (Runtime.version().feature() != 17) {
            throw new IllegalStateException("Use OpenJDK 17, the pinned Elasticsearch runtime.");
        }
        StringBuilder source = new StringBuilder();
        StringBuilder lowercase = new StringBuilder();
        for (int cp = 0; cp <= Character.MAX_CODE_POINT; cp++) {
            int lower = Character.toLowerCase(cp);
            if (lower != cp) {
                source.appendCodePoint(cp);
                lowercase.appendCodePoint(lower);
            }
        }
        System.out.printf("{%n\t\"source\": \"%s\",%n\t\"lowercase\": \"%s\"%n}%n", source, lowercase);
    }
}
