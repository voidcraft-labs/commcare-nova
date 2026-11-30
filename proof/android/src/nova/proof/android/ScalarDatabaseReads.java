package nova.proof.android;

import android.database.Cursor;
import android.database.sqlite.SQLiteDoneException;
import org.commcare.models.database.EncryptedDatabaseAdapter;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.annotation.RealObject;

/** SQLCipher's compileStatement is unavailable in the pinned Android test
 * application. Execute the identical scalar SELECT through its SQLite
 * connection so SqlStorage can choose its production iterator. */
@Implements(value = EncryptedDatabaseAdapter.class, isInAndroidSdk = false)
public class ScalarDatabaseReads {
    @RealObject private EncryptedDatabaseAdapter database;

    @Implementation
    public long runCompileStatement(String sql) {
        try (Cursor rows = database.rawQuery(sql, null)) {
            if (!rows.moveToFirst()) throw new SQLiteDoneException();
            return rows.getLong(0);
        }
    }
}
