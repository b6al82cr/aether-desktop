using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using Microsoft.Win32.SafeHandles;

// Read-only providers. AIDA64 owns hardware access; Lumen consumes its opt-in export.
// https://www.aida64.com/user-manual/hardware-monitoring/external-applications
// https://learn.microsoft.com/en-us/windows/win32/fileio/working-with-nvme-devices
internal static class TemperatureSensors
{
    internal sealed class Values
    {
        internal double Cpu = Double.NaN, Gpu = Double.NaN, Disk = Double.NaN, Memory = Double.NaN;
        internal bool Any { get { return Valid(Cpu) || Valid(Gpu) || Valid(Disk) || Valid(Memory); } }
    }

    private static bool Valid(double value) { return !Double.IsNaN(value) && value > 0 && value < 150; }
    private static double Highest(double a, double b) { return Double.IsNaN(a) ? b : Math.Max(a, b); }
    private static string Format(double value) { return Valid(value) ? value.ToString("0.0", CultureInfo.InvariantCulture) : ""; }

    internal static Values ParseAida(string fragment)
    {
        var result = new Values();
        if (String.IsNullOrEmpty(fragment)) return result;
        // Shared memory is an XML fragment, not a document. Reject DTDs/external entities.
        var settings = new XmlReaderSettings();
        settings.DtdProcessing = DtdProcessing.Prohibit;
        settings.XmlResolver = null;
        try
        {
            var document = new XmlDocument();
            document.XmlResolver = null;
            using (var reader = XmlReader.Create(new StringReader("<sensors>" + fragment + "</sensors>"), settings)) document.Load(reader);
            int cpuRank = -1;
            foreach (XmlNode sensor in document.DocumentElement.ChildNodes)
            {
                if (!String.Equals(sensor.Name, "temp", StringComparison.OrdinalIgnoreCase)) continue;
                XmlNode idNode = sensor.SelectSingleNode("id"), valueNode = sensor.SelectSingleNode("value");
                if (idNode == null || valueNode == null) continue;
                string id = idNode.InnerText.Trim().ToUpperInvariant();
                double value;
                if (!Double.TryParse(valueNode.InnerText.Trim().Replace(',', '.'), NumberStyles.Float, CultureInfo.InvariantCulture, out value) || !Valid(value)) continue;
                int rank = Regex.IsMatch(id, @"^TCPU\d*PKG$") ? 3 : Regex.IsMatch(id, @"^TCPU\d*$") ? 2 : Regex.IsMatch(id, @"^(TCC-|TCPUIAC|TCPUTCTL)") ? 1 : -1;
                if (rank >= 0 && rank >= cpuRank)
                {
                    result.Cpu = rank > cpuRank ? value : Highest(result.Cpu, value);
                    cpuRank = rank;
                }
                else if (Regex.IsMatch(id, @"^TGPU\d*(DIO|CORE)?$")) result.Gpu = Highest(result.Gpu, value);
                else if (Regex.IsMatch(id, @"^(TDIMM|TDIMMTS|TAMB)\d*$")) result.Memory = Highest(result.Memory, value);
                else if (Regex.IsMatch(id, @"^THDD\d+$")) result.Disk = Highest(result.Disk, value);
            }
        }
        catch (Exception) { return new Values(); } // A concurrent writer can leave one partial sample; retry next cycle.
        return result;
    }

    private static Values ReadAida()
    {
        try
        {
            using (var mapping = MemoryMappedFile.OpenExisting("AIDA64_SensorValues", MemoryMappedFileRights.Read))
            using (var view = mapping.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read))
            {
                byte[] bytes = new byte[(int)Math.Min(view.Capacity, 1024 * 1024)];
                view.ReadArray(0, bytes, 0, bytes.Length);
                bool unicode = bytes.Length > 1 && ((bytes[0] == 0xff && bytes[1] == 0xfe) || bytes[1] == 0);
                int start = unicode && bytes[0] == 0xff ? 2 : 0;
                int length = start;
                if (unicode) { while (length + 1 < bytes.Length && (bytes[length] != 0 || bytes[length + 1] != 0)) length += 2; }
                else { while (length < bytes.Length && bytes[length] != 0) length++; }
                return ParseAida((unicode ? Encoding.Unicode : Encoding.Default).GetString(bytes, start, length - start));
            }
        }
        catch (Exception) { return new Values(); }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string name, uint access, uint sharing, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(SafeFileHandle handle, uint control, byte[] input, int inputSize, byte[] output, int outputSize, out uint returned, IntPtr overlapped);
    private static void Put(byte[] data, int offset, uint value) { Buffer.BlockCopy(BitConverter.GetBytes(value), 0, data, offset, 4); }
    private static int[] diskIndexes = new int[0];
    private static DateTime disksAt = DateTime.MinValue;

    private static double ReadNvme()
    {
        if ((DateTime.UtcNow - disksAt).TotalSeconds > 60)
        {
            disksAt = DateTime.UtcNow;
            var indexes = new List<int>();
            try
            {
                var options = new EnumerationOptions(); options.Timeout = TimeSpan.FromSeconds(2);
                using (var query = new ManagementObjectSearcher("root\\CIMV2", "SELECT Index FROM Win32_DiskDrive", options))
                using (var disks = query.Get()) foreach (ManagementObject disk in disks) using (disk) indexes.Add(Convert.ToInt32(disk["Index"]));
            }
            catch (Exception) { }
            diskIndexes = indexes.ToArray();
        }
        double hottest = Double.NaN;
        foreach (int index in diskIndexes)
        {
            try
            {
                // Access=0: metadata query only. No raw disk reads/writes or elevation.
                using (var drive = CreateFile(@"\\.\PhysicalDrive" + index, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero))
                {
                    if (drive.IsInvalid) continue;
                    byte[] request = new byte[48 + 512], response = new byte[48 + 512];
                    Put(request, 0, 50); // StorageDeviceProtocolSpecificProperty
                    Put(request, 8, 3); // ProtocolTypeNvme
                    Put(request, 12, 2); // NVMeDataTypeLogPage
                    Put(request, 16, 2); // NVME_LOG_PAGE_HEALTH_INFO
                    Put(request, 24, 40); // offset from STORAGE_PROTOCOL_SPECIFIC_DATA
                    Put(request, 28, 512);
                    uint returned;
                    if (!DeviceIoControl(drive, 0x002d1400, request, request.Length, response, response.Length, out returned, IntPtr.Zero) || returned < 48) continue;
                    if (BitConverter.ToUInt32(response, 0) != 48 || BitConverter.ToUInt32(response, 4) != 48 || BitConverter.ToUInt32(response, 8) != 3) continue;
                    uint offset = BitConverter.ToUInt32(response, 24), count = BitConverter.ToUInt32(response, 28);
                    if (offset < 40 || count < 512 || offset > response.Length - 8 - 512 || returned < 8 + offset + 512) continue;
                    int at = 8 + (int)offset;
                    double value = (response[at + 1] | response[at + 2] << 8) - 273.15;
                    if (Valid(value)) hottest = Highest(hottest, value);
                }
            }
            catch (Exception) { }
        }
        return hottest;
    }

    internal static string Sample()
    {
        Values values = ReadAida();
        var sources = new List<string>();
        if (values.Any) sources.Add("AIDA64");
        foreach (string scope in new[] { "root\\LibreHardwareMonitor", "root\\OpenHardwareMonitor" })
        {
            try
            {
                var options = new EnumerationOptions(); options.Timeout = TimeSpan.FromSeconds(2);
                var fallback = new Values();
                using (var query = new ManagementObjectSearcher(scope, "SELECT Name, Identifier, Parent, Value FROM Sensor WHERE SensorType='Temperature'", options))
                using (var sensors = query.Get()) foreach (ManagementObject sensor in sensors) using (sensor)
                {
                    double value;
                    if (sensor["Value"] == null || !Double.TryParse(Convert.ToString(sensor["Value"], CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out value) || !Valid(value)) continue;
                    string key = (Convert.ToString(sensor["Identifier"]) + " " + Convert.ToString(sensor["Parent"]) + " " + Convert.ToString(sensor["Name"])).ToLowerInvariant();
                    if (key.Contains("/intelcpu/") || key.Contains("/amdcpu/") || key.Contains("cpu package") || key.Contains("cpu core")) fallback.Cpu = Highest(fallback.Cpu, value);
                    else if ((key.Contains("/gpu") || key.Contains("gpu core")) && !key.Contains("memory") && !key.Contains("hot spot")) fallback.Gpu = Highest(fallback.Gpu, value);
                    else if (key.Contains("/ram/") || key.Contains("/memory/") || key.Contains("dimm")) fallback.Memory = Highest(fallback.Memory, value);
                    else if (key.Contains("/nvme/") || key.Contains("/hdd/") || key.Contains("/ssd/")) fallback.Disk = Highest(fallback.Disk, value);
                }
                bool used = false;
                if (!Valid(values.Cpu) && Valid(fallback.Cpu)) { values.Cpu = fallback.Cpu; used = true; }
                if (!Valid(values.Gpu) && Valid(fallback.Gpu)) { values.Gpu = fallback.Gpu; used = true; }
                if (!Valid(values.Memory) && Valid(fallback.Memory)) { values.Memory = fallback.Memory; used = true; }
                if (!Valid(values.Disk) && Valid(fallback.Disk)) { values.Disk = fallback.Disk; used = true; }
                if (used) sources.Add(scope.Contains("Libre") ? "LibreHardwareMonitor" : "OpenHardwareMonitor");
            }
            catch (Exception) { }
        }
        // Keep the hottest disk across exported HDD/SSD sensors and native NVMe SMART.
        double nvme = ReadNvme();
        if (Valid(nvme)) { values.Disk = Highest(values.Disk, nvme); sources.Add("NVMe SMART"); }
        if (!Valid(values.Gpu))
        {
            string nvidia = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "nvidia-smi.exe");
            if (!File.Exists(nvidia)) nvidia = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe");
            try
            {
                if (File.Exists(nvidia))
                {
                    var start = new ProcessStartInfo(nvidia, "--query-gpu=temperature.gpu --format=csv,noheader,nounits");
                    start.UseShellExecute = false; start.CreateNoWindow = true; start.RedirectStandardOutput = true;
                    using (Process sample = Process.Start(start))
                    {
                        if (sample.WaitForExit(2000)) foreach (string line in sample.StandardOutput.ReadToEnd().Split('\n'))
                        {
                            double value;
                            if (Double.TryParse(line.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out value) && Valid(value)) values.Gpu = Highest(values.Gpu, value);
                        }
                        else { try { sample.Kill(); } catch (Exception) { } }
                    }
                    if (Valid(values.Gpu)) sources.Add("NVIDIA");
                }
            }
            catch (Exception) { }
        }
        return String.Join("\t", new[] { Format(values.Cpu), Format(values.Gpu), Format(values.Disk), Format(values.Memory), String.Join(" / ", sources.ToArray()) });
    }
}
