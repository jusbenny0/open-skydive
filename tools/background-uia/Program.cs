using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Automation.Provider;
using System.Windows.Forms;

namespace BackgroundUiaProbe
{
    internal static class NativeMethods
    {
        public const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
        public const uint WINEVENT_OUTOFCONTEXT = 0x0000;
        public const uint WM_CHAR = 0x0102;

        public delegate void WinEventDelegate(
            IntPtr hWinEventHook,
            uint eventType,
            IntPtr hwnd,
            int idObject,
            int idChild,
            uint dwEventThread,
            uint dwmsEventTime);

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
        }

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool AllowSetForegroundWindow(int dwProcessId);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        public static extern IntPtr SetWinEventHook(
            uint eventMin,
            uint eventMax,
            IntPtr hmodWinEventProc,
            WinEventDelegate lpfnWinEventProc,
            uint idProcess,
            uint idThread,
            uint dwFlags);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool UnhookWinEvent(IntPtr hWinEventHook);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    }

    internal sealed class NonActivatingForm : Form
    {
        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }
    }

    // Native UIA IInvokeProvider button that does not call BM_CLICK / SetFocus.
    // Standard WinForms Button falls back to the Win32/MSAA bridge whose BM_CLICK
    // activates its top-level window on Windows 11.
    internal sealed class CooperativeUiaButton : Control
    {
        private const int WM_GETOBJECT = 0x003D;
        private CooperativeButtonProvider provider;

        public event EventHandler Invoked;

        public CooperativeUiaButton()
        {
            SetStyle(ControlStyles.Selectable, false);
            TabStop = false;
        }

        internal void TriggerInvoke()
        {
            EventHandler handler = Invoked;
            if (handler != null) handler(this, EventArgs.Empty);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            provider = new CooperativeButtonProvider(this, Handle, Text);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            ControlPaint.DrawButton(e.Graphics, ClientRectangle, ButtonState.Normal);
            TextRenderer.DrawText(
                e.Graphics,
                Text,
                Font,
                ClientRectangle,
                ForeColor,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_GETOBJECT &&
                unchecked((int)m.LParam.ToInt64()) == AutomationInteropProvider.RootObjectId &&
                provider != null)
            {
                m.Result = AutomationInteropProvider.ReturnRawElementProvider(Handle, m.WParam, m.LParam, provider);
                return;
            }
            base.WndProc(ref m);
        }

        private sealed class CooperativeButtonProvider : IRawElementProviderSimple, IInvokeProvider
        {
            private readonly CooperativeUiaButton owner;
            private readonly IntPtr hwnd;
            private readonly string title;

            public CooperativeButtonProvider(CooperativeUiaButton owner, IntPtr hwnd, string title)
            {
                this.owner = owner;
                this.hwnd = hwnd;
                this.title = title;
            }

            public ProviderOptions ProviderOptions
            {
                get { return ProviderOptions.ServerSideProvider; }
            }

            public IRawElementProviderSimple HostRawElementProvider
            {
                get { return AutomationInteropProvider.HostProviderFromHandle(hwnd); }
            }

            public object GetPatternProvider(int patternId)
            {
                if (patternId == InvokePatternIdentifiers.Pattern.Id) return this;
                return null;
            }

            public object GetPropertyValue(int propertyId)
            {
                if (propertyId == AutomationElementIdentifiers.ControlTypeProperty.Id) return ControlType.Button.Id;
                if (propertyId == AutomationElementIdentifiers.NameProperty.Id) return title;
                if (propertyId == AutomationElementIdentifiers.IsControlElementProperty.Id) return true;
                if (propertyId == AutomationElementIdentifiers.IsContentElementProperty.Id) return true;
                if (propertyId == AutomationElementIdentifiers.IsEnabledProperty.Id) return true;
                return null;
            }

            public void Invoke()
            {
                if (owner.IsDisposed || !owner.IsHandleCreated) return;
                owner.BeginInvoke((MethodInvoker)delegate
                {
                    owner.TriggerInvoke();
                });
            }
        }
    }

    internal static class Program
    {
        private const string ButtonTitle = "Increment probe counter";
        private static readonly string[] ValidScenarios = { "cooperative", "activate", "stop", "unknown" };

        [STAThread]
        private static int Main(string[] args)
        {
            NativeMethods.SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            if (args.Length >= 2 && args[0] == "--target" && IsValidScenario(args[1]))
            {
                IntPtr parentHwnd = IntPtr.Zero;
                if (args.Length >= 3)
                {
                    long rawHwnd;
                    if (long.TryParse(args[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out rawHwnd))
                    {
                        parentHwnd = new IntPtr(rawHwnd);
                    }
                }
                return RunTarget(args[1], parentHwnd);
            }

            if (args.Length == 2 && args[0] == "--run" && IsValidScenario(args[1]))
            {
                return RunForeground(args[1]);
            }

            Console.Error.WriteLine("Usage: probe.exe --run cooperative|activate|stop|unknown");
            return 2;
        }

        private static bool IsValidScenario(string value)
        {
            for (int i = 0; i < ValidScenarios.Length; i++)
            {
                if (ValidScenarios[i] == value) return true;
            }
            return false;
        }

        private static int RunTarget(string scenario, IntPtr parentHwnd)
        {
            Form form = new NonActivatingForm();
            form.Text = "UIA probe - target";
            form.ClientSize = new Size(300, 110);
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.MaximizeBox = false;
            form.MinimizeBox = false;
            form.StartPosition = FormStartPosition.Manual;

            Rectangle workArea = Screen.PrimaryScreen.WorkingArea;
            int centerX = workArea.Left + (workArea.Width - form.Width) / 2;
            int centerY = workArea.Top + (workArea.Height - form.Height) / 2;
            form.Location = new Point(centerX + 180, centerY);

            TextBox field = new TextBox();
            field.Location = new Point(20, 18);
            field.Size = new Size(260, 26);
            form.Controls.Add(field);

            CooperativeUiaButton button = new CooperativeUiaButton();
            button.Text = ButtonTitle;
            button.Name = "IncrementProbeCounter";
            button.Location = new Point(20, 56);
            button.Size = new Size(260, 34);
            form.Controls.Add(button);

            int count = 0;
            bool recording = false;
            List<string> events = new List<string>();
            System.Windows.Forms.Timer restoreTimer = null;

            form.Activated += delegate
            {
                if (recording) events.Add("activated");
            };

            form.Deactivate += delegate
            {
                if (recording) events.Add("deactivated");
            };

            button.Invoked += delegate
            {
                count++;
                if (scenario == "activate")
                {
                    NativeMethods.SetForegroundWindow(form.Handle);
                    form.Activate();
                    if (parentHwnd != IntPtr.Zero && restoreTimer == null)
                    {
                        restoreTimer = new System.Windows.Forms.Timer();
                        restoreTimer.Interval = 120;
                        restoreTimer.Tick += delegate
                        {
                            restoreTimer.Stop();
                            restoreTimer.Dispose();
                            restoreTimer = null;
                            NativeMethods.SetForegroundWindow(parentHwnd);
                        };
                        restoreTimer.Start();
                    }
                }
            };

            form.Shown += delegate
            {
                Console.WriteLine("hwnd " + form.Handle.ToInt64().ToString(CultureInfo.InvariantCulture));
                Console.Out.Flush();

                Thread reader = new Thread(delegate()
                {
                    try
                    {
                        string line;
                        while ((line = Console.ReadLine()) != null)
                        {
                            string command = line.Trim();
                            if (form.IsDisposed || !form.IsHandleCreated) break;
                            form.BeginInvoke((MethodInvoker)delegate
                            {
                                if (command == "arm")
                                {
                                    recording = true;
                                    Console.WriteLine("ready " + count.ToString(CultureInfo.InvariantCulture));
                                    Console.Out.Flush();
                                }
                                else if (command == "verify")
                                {
                                    // Withhold verification in the fault case; only the later audit sees the count.
                                    if (scenario != "unknown")
                                    {
                                        Console.WriteLine("observed " + count.ToString(CultureInfo.InvariantCulture));
                                        Console.Out.Flush();
                                    }
                                }
                                else if (command == "audit")
                                {
                                    string emptyFlag = field.Text.Length == 0 ? "true" : "false";
                                    string ev = string.Join(",", events.ToArray());
                                    Console.WriteLine(
                                        "audit " +
                                        count.ToString(CultureInfo.InvariantCulture) + " " +
                                        emptyFlag + " " +
                                        ev);
                                    Console.Out.Flush();
                                    form.Close();
                                }
                            });
                        }
                    }
                    catch
                    {
                        // Parent closed its pipe.
                    }
                    try
                    {
                        if (!form.IsDisposed && form.IsHandleCreated)
                        {
                            form.BeginInvoke((MethodInvoker)delegate { form.Close(); });
                        }
                    }
                    catch
                    {
                    }
                });
                reader.IsBackground = true;
                reader.Start();
            };

            Application.Run(form);
            return 0;
        }

        private static int RunForeground(string scenario)
        {
            Form form = new Form();
            form.Text = "UIA probe - typing";
            form.ClientSize = new Size(300, 110);
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.MaximizeBox = false;
            form.MinimizeBox = false;
            form.StartPosition = FormStartPosition.Manual;

            Rectangle workArea = Screen.PrimaryScreen.WorkingArea;
            int centerX = workArea.Left + (workArea.Width - form.Width) / 2;
            int centerY = workArea.Top + (workArea.Height - form.Height) / 2;
            form.Location = new Point(centerX - 180, centerY);

            TextBox field = new TextBox();
            field.Location = new Point(20, 40);
            field.Size = new Size(260, 26);
            form.Controls.Add(field);

            bool recording = false;
            List<string> fgEvents = new List<string>();
            int winEventSwitches = 0;
            int sampledFocusLosses = 0;
            bool pointerMoved = false;
            bool pointerReadFailed = false;
            NativeMethods.POINT initialPointer = new NativeMethods.POINT();
            IntPtr winEventHook = IntPtr.Zero;
            Process child = null;
            int exitCode = 0;

            Func<bool> isFocusedNow = delegate
            {
                return !form.IsDisposed &&
                       form.IsHandleCreated &&
                       NativeMethods.GetForegroundWindow() == form.Handle &&
                       form.ContainsFocus &&
                       field.Focused;
            };

            Action<char> typeLocalChar = delegate(char ch)
            {
                if (isFocusedNow())
                {
                    NativeMethods.SendMessage(field.Handle, NativeMethods.WM_CHAR, (IntPtr)ch, (IntPtr)1);
                }
            };

            NativeMethods.WinEventDelegate hookCallback = delegate(
                IntPtr hWinEventHook,
                uint eventType,
                IntPtr hwnd,
                int idObject,
                int idChild,
                uint dwEventThread,
                uint dwmsEventTime)
            {
                if (recording && hwnd != IntPtr.Zero && hwnd != form.Handle)
                {
                    winEventSwitches++;
                }
            };

            form.Activated += delegate
            {
                if (recording) fgEvents.Add("activated");
            };

            form.Deactivate += delegate
            {
                if (recording) fgEvents.Add("deactivated");
            };

            System.Windows.Forms.Timer sampler = new System.Windows.Forms.Timer();
            sampler.Interval = 10;
            sampler.Tick += delegate
            {
                if (!recording) return;
                if (!isFocusedNow()) sampledFocusLosses++;
                NativeMethods.POINT current;
                if (!NativeMethods.GetCursorPos(out current)) pointerReadFailed = true;
                else if (current.X != initialPointer.X || current.Y != initialPointer.Y) pointerMoved = true;
            };

            Queue<string> replyQueue = new Queue<string>();
            object replyLock = new object();
            AutoResetEvent replySignal = new AutoResetEvent(false);

            Func<int, string> waitForReply = delegate(int timeoutMs)
            {
                Stopwatch sw = Stopwatch.StartNew();
                while (true)
                {
                    lock (replyLock)
                    {
                        if (replyQueue.Count > 0) return replyQueue.Dequeue();
                    }
                    int remaining = timeoutMs - (int)sw.ElapsedMilliseconds;
                    if (remaining <= 0) return null;
                    Application.DoEvents();
                    replySignal.WaitOne(Math.Min(10, remaining));
                }
            };

            Action<int> pumpDelay = delegate(int ms)
            {
                Stopwatch sw = Stopwatch.StartNew();
                while (sw.ElapsedMilliseconds < ms)
                {
                    Application.DoEvents();
                    Thread.Sleep(5);
                }
            };

            Action cleanup = delegate
            {
                recording = false;
                sampler.Stop();
                sampler.Dispose();
                if (winEventHook != IntPtr.Zero)
                {
                    NativeMethods.UnhookWinEvent(winEventHook);
                    winEventHook = IntPtr.Zero;
                }
                if (child != null)
                {
                    try
                    {
                        if (!child.HasExited && !child.WaitForExit(1000))
                        {
                            child.Kill();
                        }
                    }
                    catch
                    {
                    }
                    child.Dispose();
                    child = null;
                }
            };

            form.Shown += delegate
            {
                try
                {
                    NativeMethods.SetForegroundWindow(form.Handle);
                    form.Activate();
                    field.Focus();
                    pumpDelay(120);

                    string exePath = Process.GetCurrentProcess().MainModule.FileName;
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = exePath;
                    psi.Arguments = string.Format(
                        CultureInfo.InvariantCulture,
                        "--target {0} {1}",
                        scenario,
                        form.Handle.ToInt64());
                    psi.UseShellExecute = false;
                    psi.RedirectStandardInput = true;
                    psi.RedirectStandardOutput = true;
                    psi.RedirectStandardError = true;
                    psi.CreateNoWindow = false;

                    child = Process.Start(psi);
                    if (child == null) throw new InvalidOperationException("Failed to start target process.");

                    // Permit the target process to call SetForegroundWindow so the negative control
                    // genuinely tests focus theft rather than being silently blocked by Windows lock timeout.
                    NativeMethods.AllowSetForegroundWindow(child.Id);

                    Thread stdoutReader = new Thread(delegate()
                    {
                        try
                        {
                            string line;
                            while ((line = child.StandardOutput.ReadLine()) != null)
                            {
                                lock (replyLock)
                                {
                                    replyQueue.Enqueue(line.Trim());
                                }
                                replySignal.Set();
                            }
                        }
                        catch
                        {
                        }
                    });
                    stdoutReader.IsBackground = true;
                    stdoutReader.Start();

                    string hwndLine = waitForReply(5000);
                    if (hwndLine == null || !hwndLine.StartsWith("hwnd ", StringComparison.Ordinal))
                    {
                        throw new InvalidOperationException("Target process did not report HWND.");
                    }
                    IntPtr targetHwnd = new IntPtr(long.Parse(hwndLine.Substring(5).Trim(), CultureInfo.InvariantCulture));

                    // Resolve the target button's InvokePattern before arming (read-only discovery),
                    // matching macOS background-ax which resolves the element before arming.
                    InvokePattern preparedInvoke = null;
                    if (scenario != "stop")
                    {
                        Exception resolveError = null;
                        ManualResetEvent resolveDone = new ManualResetEvent(false);
                        Thread resolveThread = new Thread(delegate()
                        {
                            try
                            {
                                preparedInvoke = ResolveTargetInvokePattern(targetHwnd);
                            }
                            catch (Exception ex)
                            {
                                resolveError = ex;
                            }
                            finally
                            {
                                resolveDone.Set();
                            }
                        });
                        resolveThread.IsBackground = true;
                        resolveThread.SetApartmentState(ApartmentState.MTA);
                        resolveThread.Start();
                        Stopwatch waitResolve = Stopwatch.StartNew();
                        while (!resolveDone.WaitOne(10))
                        {
                            Application.DoEvents();
                            if (waitResolve.ElapsedMilliseconds > 5000)
                                throw new TimeoutException("Timed out resolving UIA InvokePattern.");
                        }
                        if (resolveError != null) throw resolveError;
                    }

                    // Re-confirm foreground focus before arming (retry briefly during setup).
                    for (int attempt = 0; attempt < 10 && !isFocusedNow(); attempt++)
                    {
                        form.TopMost = true;
                        NativeMethods.SetForegroundWindow(form.Handle);
                        form.Activate();
                        form.BringToFront();
                        field.Focus();
                        form.TopMost = false;
                        pumpDelay(60);
                    }

                    if (!isFocusedNow())
                    {
                        throw new InvalidOperationException("Foreground typing field did not acquire focus during setup.");
                    }

                    if (!NativeMethods.GetCursorPos(out initialPointer))
                        throw new InvalidOperationException("Cannot sample the initial pointer position.");
                    winEventHook = NativeMethods.SetWinEventHook(
                        NativeMethods.EVENT_SYSTEM_FOREGROUND,
                        NativeMethods.EVENT_SYSTEM_FOREGROUND,
                        IntPtr.Zero,
                        hookCallback,
                        0,
                        0,
                        NativeMethods.WINEVENT_OUTOFCONTEXT);
                    if (winEventHook == IntPtr.Zero)
                    {
                        throw new InvalidOperationException("SetWinEventHook(EVENT_SYSTEM_FOREGROUND) failed.");
                    }

                    child.StandardInput.WriteLine("arm");
                    child.StandardInput.Flush();
                    string readyLine = waitForReply(3000);
                    if (readyLine != "ready 0")
                    {
                        throw new InvalidOperationException("Expected a zero counter at arm time.");
                    }

                    recording = true;
                    sampler.Start();

                    // Pre-dispatch local key event.
                    typeLocalChar('a');

                    int uiaCalls = 0;
                    string outcome = "uncertain";
                    bool verificationTimedOut = false;

                    if (scenario == "stop")
                    {
                        // Cancel the queued local request before dispatching any UIA call.
                        outcome = "stopped";
                        pumpDelay(60);
                        typeLocalChar('c');
                    }
                    else
                    {
                        Exception invokeError = null;
                        ManualResetEvent invokeDone = new ManualResetEvent(false);
                        uiaCalls = 1;
                        Thread invokeThread = new Thread(delegate()
                        {
                            try
                            {
                                preparedInvoke.Invoke();
                            }
                            catch (Exception ex)
                            {
                                invokeError = ex;
                            }
                            finally
                            {
                                invokeDone.Set();
                            }
                        });
                        invokeThread.IsBackground = true;
                        invokeThread.SetApartmentState(ApartmentState.MTA);
                        invokeThread.Start();

                        // Middle key event 50 ms after scheduling the UIA invoke.
                        pumpDelay(50);
                        typeLocalChar('b');

                        // Wait for invoke completion and (in activate) focus restoration before verification.
                        Stopwatch waitInvoke = Stopwatch.StartNew();
                        while (!invokeDone.WaitOne(10))
                        {
                            Application.DoEvents();
                            if (waitInvoke.ElapsedMilliseconds > 5000)
                            {
                                throw new TimeoutException("Timed out waiting for UIA InvokePattern.");
                            }
                        }
                        if (invokeError != null) throw invokeError;

                        pumpDelay(scenario == "activate" ? 220 : 60);

                        child.StandardInput.WriteLine("verify");
                        child.StandardInput.Flush();
                        string verifyLine = waitForReply(400);
                        if (verifyLine == "observed 1")
                        {
                            outcome = "verified";
                            verificationTimedOut = false;
                        }
                        else
                        {
                            outcome = "uncertain";
                            verificationTimedOut = verifyLine == null;
                        }

                        // Final local key event after verification/timeout.
                        typeLocalChar('c');
                    }

                    // Separate audit reads actual counter and target events without retrying the action.
                    child.StandardInput.WriteLine("audit");
                    child.StandardInput.Flush();
                    string auditLine = waitForReply(3000);
                    if (auditLine == null || !auditLine.StartsWith("audit ", StringComparison.Ordinal))
                    {
                        throw new InvalidOperationException("Target process did not return audit.");
                    }

                    bool finalFocused = isFocusedNow();
                    recording = false;
                    sampler.Stop();
                    if (pointerReadFailed)
                        throw new InvalidOperationException("Pointer sampling failed during the probe.");

                    string[] parts = auditLine.Split(new[] { ' ' }, 4);
                    int counterDelta = int.Parse(parts[1], CultureInfo.InvariantCulture);
                    bool targetTextEmpty = parts[2] == "true";
                    string[] targetEvents = (parts.Length >= 4 && parts[3].Length > 0)
                        ? parts[3].Split(',')
                        : new string[0];

                    string fgText = (field.Text == "abc" || field.Text == "ac") ? field.Text : "mismatch";

                    Console.WriteLine(BuildJsonReport(
                        scenario,
                        uiaCalls,
                        counterDelta,
                        outcome,
                        fgText,
                        targetTextEmpty,
                        pointerMoved,
                        fgEvents.ToArray(),
                        targetEvents,
                        winEventSwitches,
                        sampledFocusLosses,
                        finalFocused,
                        verificationTimedOut));
                    Console.Out.Flush();
                }
                catch (Exception ex)
                {
                    exitCode = 1;
                    Console.Error.WriteLine(scenario + " ERROR " + ex.Message);
                }
                finally
                {
                    cleanup();
                    GC.KeepAlive(hookCallback);
                    form.Close();
                }
            };

            Application.Run(form);
            return exitCode;
        }

        private static InvokePattern ResolveTargetInvokePattern(IntPtr targetHwnd)
        {
            AutomationElement root = AutomationElement.FromHandle(targetHwnd);
            if (root == null) throw new InvalidOperationException("AutomationElement.FromHandle returned null.");

            Condition condition = new AndCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                new PropertyCondition(AutomationElement.NameProperty, ButtonTitle));

            AutomationElement button = root.FindFirst(TreeScope.Descendants, condition);
            if (button == null) throw new InvalidOperationException("Named probe button not found in target window.");

            object patternObj;
            if (!button.TryGetCurrentPattern(InvokePattern.Pattern, out patternObj))
            {
                throw new InvalidOperationException("Target button does not expose InvokePattern.");
            }

            return (InvokePattern)patternObj;
        }

        private static string EscapeJson(string s)
        {
            if (s == null) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        private static string FormatJsonStringArray(string[] items)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append('[');
            for (int i = 0; i < items.Length; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append('"').Append(EscapeJson(items[i])).Append('"');
            }
            sb.Append(']');
            return sb.ToString();
        }

        private static string BuildJsonReport(
            string scenario,
            int uiaCalls,
            int counterDelta,
            string outcome,
            string foregroundText,
            bool targetTextEmpty,
            bool pointerMoved,
            string[] foregroundEvents,
            string[] targetEvents,
            int winEventSwitches,
            int sampledFocusLosses,
            bool finalFocused,
            bool verificationTimedOut)
        {
            return string.Format(
                CultureInfo.InvariantCulture,
                "{{\"scenario\":\"{0}\",\"uiaCalls\":{1},\"counterDelta\":{2},\"outcome\":\"{3}\",\"foregroundText\":\"{4}\",\"targetTextEmpty\":{5},\"pointerMoved\":{6},\"foregroundEvents\":{7},\"targetEvents\":{8},\"winEventSwitches\":{9},\"sampledFocusLosses\":{10},\"finalFocused\":{11},\"verificationTimedOut\":{12}}}",
                EscapeJson(scenario),
                uiaCalls,
                counterDelta,
                EscapeJson(outcome),
                EscapeJson(foregroundText),
                targetTextEmpty ? "true" : "false",
                pointerMoved ? "true" : "false",
                FormatJsonStringArray(foregroundEvents),
                FormatJsonStringArray(targetEvents),
                winEventSwitches,
                sampledFocusLosses,
                finalFocused ? "true" : "false",
                verificationTimedOut ? "true" : "false");
        }
    }
}
