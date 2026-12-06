package studio.stretch.prostretch;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

// MainActivity.java — the Android app's entry point: Capacitor's web shell, plus our own native plugin.
public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ProStretchFolderPlugin.class);   // choosing folders, reading songs (see ProStretchFolderPlugin.java)
        super.onCreate(savedInstanceState);
    }
}
