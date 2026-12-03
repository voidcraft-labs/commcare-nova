package app.commcare.nova.androidpreview;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** Connects the signed Preview page's media and location controls to Android. */
final class PreviewHostChrome extends WebChromeClient {
    private static final int CHOOSE_FILE = 20;
    private static final int REQUEST_PERMISSION = 21;
    interface OriginCheck {
        boolean allows(Uri uri);
    }

    private final Activity host;
    private final OriginCheck trustedOrigin;
    private ValueCallback<Uri[]> files;
    private PermissionRequest media;
    private String locationOrigin;
    private GeolocationPermissions.Callback location;
    private boolean askingPermission;

    PreviewHostChrome(Activity host, OriginCheck trustedOrigin) {
        this.host = host;
        this.trustedOrigin = trustedOrigin;
    }

    @Override
    public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (!trustedOrigin.allows(Uri.parse(view.getUrl() == null ? "" : view.getUrl()))) return false;
        if (files != null) files.onReceiveValue(null);
        files = callback;
        Intent picker = params.createIntent();
        try {
            host.startActivityForResult(picker, CHOOSE_FILE);
        } catch (ActivityNotFoundException unavailable) {
            completeFiles(null);
        }
        return true;
    }

    @Override
    public void onPermissionRequest(PermissionRequest request) {
        if (permissionPending() || !trustedOrigin.allows(request.getOrigin())) {
            request.deny();
            return;
        }
        Set<String> missing = new LinkedHashSet<>();
        for (String capability : request.getResources()) {
            String permission = switch (capability) {
                case PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA;
                case PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO;
                default -> null;
            };
            if (permission == null) {
                request.deny();
                return;
            }
            if (!granted(permission)) missing.add(permission);
        }
        if (missing.isEmpty()) {
            request.grant(request.getResources());
            return;
        }
        media = request;
        askingPermission = true;
        host.requestPermissions(missing.toArray(new String[0]), REQUEST_PERMISSION);
    }

    @Override
    public void onPermissionRequestCanceled(PermissionRequest request) {
        if (media == request) media = null;
    }

    @Override
    public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
        if (permissionPending() || !trustedOrigin.allows(Uri.parse(origin))) {
            callback.invoke(origin, false, false);
            return;
        }
        if (locationAvailable()) {
            callback.invoke(origin, true, false);
            return;
        }
        locationOrigin = origin;
        location = callback;
        askingPermission = true;
        host.requestPermissions(new String[] {
                Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION
        }, REQUEST_PERMISSION);
    }

    @Override
    public void onGeolocationPermissionsHidePrompt() {
        location = null;
        locationOrigin = null;
    }

    void receivePermissionResult(int requestCode) {
        if (requestCode != REQUEST_PERMISSION) return;
        askingPermission = false;
        if (media != null) {
            PermissionRequest request = media;
            media = null;
            List<String> allowed = new ArrayList<>();
            for (String capability : request.getResources()) {
                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(capability) && granted(Manifest.permission.CAMERA)) {
                    allowed.add(capability);
                }
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(capability) && granted(Manifest.permission.RECORD_AUDIO)) {
                    allowed.add(capability);
                }
            }
            if (allowed.isEmpty()) request.deny();
            else request.grant(allowed.toArray(new String[0]));
        }
        if (location != null) {
            GeolocationPermissions.Callback callback = location;
            String origin = locationOrigin;
            onGeolocationPermissionsHidePrompt();
            callback.invoke(origin, locationAvailable(), false);
        }
    }

    void receiveFileResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == CHOOSE_FILE && files != null) {
            Uri[] result = FileChooserParams.parseResult(resultCode, data);
            if (result != null) {
                for (Uri item : result) {
                    if (!"content".equals(item.getScheme())) {
                        completeFiles(null);
                        return;
                    }
                }
            }
            completeFiles(result);
        }
    }

    void close() {
        completeFiles(null);
        if (media != null) media.deny();
        media = null;
        if (location != null) location.invoke(locationOrigin, false, false);
        onGeolocationPermissionsHidePrompt();
    }

    private boolean permissionPending() {
        return askingPermission;
    }

    private boolean locationAvailable() {
        return granted(Manifest.permission.ACCESS_COARSE_LOCATION) || granted(Manifest.permission.ACCESS_FINE_LOCATION);
    }

    private boolean granted(String permission) {
        return host.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private void completeFiles(Uri[] result) {
        ValueCallback<Uri[]> callback = files;
        files = null;
        if (callback != null) callback.onReceiveValue(result);
    }
}
